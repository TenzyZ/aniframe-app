import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem, VectorStroke } from '../../../types/editor';
import { useSubViewStore, type SubViewImageItem } from '../../../stores/useSubViewStore';
import { decodePng } from '../../../utils/pixelPatch';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import {
  computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot,
} from '../mcpDispatcher';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import type { RasterAdapter } from '../tools/raster';

/** Run while the tracing is under way, for whatever the artist does meanwhile. */
const meanwhile = vi.hoisted(() => ({ run: () => {} }));
vi.mock('../../../utils/lineTraceAsync', async () => {
  const { traceLines } = await import('../../../utils/lineTrace');
  return {
    traceLinesAsync: async (...args: Parameters<typeof traceLines>) => {
      meanwhile.run();
      return traceLines(...args);
    },
  };
});
vi.mock('../../../stores/useSubViewStore', async (original) => ({
  ...(await original<typeof import('../../../stores/useSubViewStore')>()),
  hydrateSubViewImages: vi.fn(async () => {}),
}));
// Until the tool is registered in `tools/index.ts`, it is added here.
vi.mock('../tools', async (original) => {
  const real = await original<typeof import('../tools')>();
  const { lineTraceTools } = await import('../tools/lineTrace');
  const missing = real.MCP_TOOL_MODULES.some((tool) => tool.name === 'line_trace') ? [] : lineTraceTools;
  return { ...real, MCP_TOOL_MODULES: [...real.MCP_TOOL_MODULES, ...missing] };
});

const ctx = { sessionId: 's', requestId: 'r', docId: 'doc-1' };

/** Transparent pixels with a solid bar from (x0, y) to (x1, y + thick). */
function bar(width: number, height: number, x0: number, x1: number, y: number, thick: number, color = [20, 30, 40]) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let row = y; row < y + thick; row++) {
    for (let column = x0; column < x1; column++) rgba.set([...color, 255], (row * width + column) * 4);
  }
  return rgba;
}

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

const dot = (id: string): VectorStroke => ({
  id, layerId: 'lines', tool: 'pen', knots: [{ x: 1, y: 1, pressure: 1, width: 2, timestamp: 0 }], color: '#000000',
  baseWidth: 2, opacity: 1, bounds: { minX: 0, minY: 0, maxX: 2, maxY: 2 },
});

function setup(held: VectorStroke[] = []) {
  const editor = { history: 1, references: true, revoked: false };
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 400, height: 200, colorMode: 'color', activeLayerId: 'paint',
    layers: [layer('lines', { type: 'vector', vectorStrokes: held }), layer('paint'), layer('cel-a'), layer('cel-b')],
    timeline: {
      fps: 12, totalFrames: 24, currentFrame: 0, cels: { 0: 'cel-a', 6: 'cel-b' },
      onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
      isPlaying: false, loop: true,
    },
  };
  // A 60x4 bar whose top left is at (100, 50) on the canvas.
  const painted = { x: 100, y: 50, width: 60, height: 4, rgba: bar(60, 4, 0, 60, 0, 4) };
  const raster = {
    readLayer: vi.fn<RasterAdapter['readLayer']>(async () => painted),
    writeRect: vi.fn<RasterAdapter['writeRect']>(async () => {}),
    decodePicture: vi.fn<RasterAdapter['decodePicture']>(async (bytes) => decodePng(bytes)),
    render: vi.fn<RasterAdapter['render']>(),
  } satisfies RasterAdapter;
  type Change = { add?: VectorStroke[] };
  const vector = {
    commit: vi.fn(async (_doc: string, _layer: string, change: Change, _label: string) => {
      editor.history++;
      return { addedIds: (change.add ?? []).map((_, i) => `s${i}`) };
    }),
    addLayer: vi.fn(async (_doc: string, _request: unknown, change: Change, _label: string) => {
      editor.history++;
      return { layerId: 'fresh', addedIds: (change.add ?? []).map((_, i) => `s${i}`) };
    }),
  };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `1:e${editor.history}`,
    getHistoryPosition: async () => 0,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(),
    groups: { raster, vector },
  } as unknown as McpEditorAdapter;
  const options = { get references() { return editor.references; }, isRevoked: () => editor.revoked };
  const call = async (args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, 'line_trace', { expectedRevision: computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1')), ...args }, adapter, options);
  /** The call's error, having checked that nothing was written. */
  const refused = async (args: Record<string, unknown>) => {
    const res = await call(args);
    expect(res.isError, JSON.stringify(res.content)).toBe(true);
    expect(vector.commit).not.toHaveBeenCalled();
    expect(vector.addLayer).not.toHaveBeenCalled();
    return String(res.structuredContent?.error);
  };
  const added = () => (vector.addLayer.mock.calls[0]?.[2] ?? vector.commit.mock.calls[0][2]).add!;
  return { editor, snapshot, painted, raster, vector, adapter, call, refused, added };
}

const picture = (width: number, height: number, rgba: Uint8ClampedArray) =>
  ({
    id: 'sheet', name: 'sheet.png', width, height, zoom: 1,
    src: `data:image/png;base64,${bytesToBase64(encodeRgbaPng(width, height, rgba))}`,
  }) as SubViewImageItem;

beforeEach(() => {
  meanwhile.run = () => {};
  // A 30x2 line in a 40x20 picture: the canvas is exactly ten times as large.
  useSubViewStore.setState({ items: [picture(40, 20, bar(40, 20, 5, 35, 9, 2))], activeId: 'sheet' });
});

const ends = (stroke: VectorStroke) => [stroke.knots[0], stroke.knots[stroke.knots.length - 1]].sort((a, b) => a.x - b.x);

describe('line_trace', () => {
  it('stays small enough to be paid for in every context', () => {
    const definition = buildMcpToolDefinitions('link').find((tool) => tool.name === 'line_trace')!;
    expect(JSON.stringify(definition).length).toBeLessThanOrEqual(1160);
    expect(definition.annotations).toMatchObject({ destructiveHint: false });
  });

  it('traces a layer in place onto a new layer, as one undo step', async () => {
    const t = setup();
    const res = await t.call({ layerId: 'paint', newLayer: { name: 'Ink', aboveLayerId: 'paint' } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(t.vector.addLayer).toHaveBeenCalledTimes(1);
    expect(t.vector.commit).not.toHaveBeenCalled();
    expect(t.vector.addLayer.mock.calls[0][1]).toEqual({ name: 'Ink', aboveLayerId: 'paint' });
    const [stroke] = t.added();
    expect(stroke).toMatchObject({ tool: 'pen', color: '#141E28', opacity: 1, closed: false });
    const [left, right] = ends(stroke);
    expect(left.x).toBeGreaterThan(100);
    expect(left.x).toBeLessThan(104);
    expect(right.x).toBeGreaterThan(156);
    expect(right.x).toBeLessThan(160);
    expect(left.y).toBeCloseTo(52, 0);
    expect(left.width).toBeCloseTo(4, 0);
    expect(stroke.baseWidth).toBeGreaterThanOrEqual(left.width);
    expect(left.pressure).toBeCloseTo(left.width / stroke.baseWidth, 2);
    expect(res.structuredContent).toMatchObject({
      layerId: 'fresh', lines: 1, shapes: 0, points: stroke.knots.length, dropped: 0, revision: expect.any(String),
      bounds: { x: 100, y: 50, width: 60, height: 4 },
    });
    expect(res.structuredContent).not.toHaveProperty('ids');
    expect(JSON.stringify(res.content)).toContain('vector_list');
    expect(t.snapshot).toMatchObject({ activeLayerId: 'paint', timeline: { currentFrame: 0 } });
  });

  it('traces a cel that is not shown into an existing vector layer, within a crop', async () => {
    const t = setup();
    const res = await t.call({ layerId: 'cel-b', targetLayerId: 'lines', crop: { x: 90, y: 40, width: 40, height: 30 }, color: '#aa0000' });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(t.raster.readLayer).toHaveBeenCalledWith('doc-1', 'cel-b');
    expect(t.vector.commit).toHaveBeenCalledTimes(1);
    expect(t.vector.commit.mock.calls[0][1]).toBe('lines');
    const [stroke] = t.added();
    expect(stroke.color).toBe('#AA0000');
    expect(ends(stroke)[1].x).toBeLessThan(130);
  });

  it('turns thick ink into a filled shape', async () => {
    const t = setup();
    t.raster.readLayer.mockResolvedValue({ x: 10, y: 10, width: 50, height: 40, rgba: bar(50, 40, 0, 50, 0, 40) });
    const res = await t.call({ layerId: 'paint', targetLayerId: 'lines' });
    expect(res.structuredContent).toMatchObject({ lines: 0, shapes: 1, bounds: { x: 10, y: 10, width: 50, height: 40 } });
    expect(t.added()[0]).toMatchObject({
      color: 'none', fillColor: '#141E28', fillRule: 'evenodd', curveType: 'bezier', closed: true,
    });
  });

  it('traces a reference at its own size and scales the strokes into place', async () => {
    const t = setup();
    const res = await t.call({ reference: 'sheet', newLayer: { name: 'Traced' } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const [left, right] = ends(t.added()[0]);
    expect(left.x).toBeGreaterThanOrEqual(50);
    expect(left.x).toBeLessThan(65);
    expect(right.x).toBeGreaterThan(335);
    expect(right.x).toBeLessThanOrEqual(350);
    expect(left.y).toBeCloseTo(100, -0.5);
    expect(left.width).toBeCloseTo(20, -0.5);
    expect(t.raster.decodePicture.mock.calls[0][1]).toBe('original');
  });

  it('places a cropped reference where asked, at its own size', async () => {
    const t = setup();
    await t.call({ reference: 'sheet', newLayer: { name: 'Traced' }, crop: { x: 0, y: 5, width: 20, height: 10 }, fit: 'original', x: 200, y: 100 });
    const [left, right] = ends(t.added()[0]);
    expect(left.x).toBeGreaterThanOrEqual(205);
    expect(right.x).toBeLessThanOrEqual(220);
    expect(left.y).toBeCloseTo(105, 0);
    expect(left.width).toBeCloseTo(2, 0);
  });

  it('reads references only while the artist shares them, checked again after tracing', async () => {
    const off = setup();
    off.editor.references = false;
    expect(await off.refused({ reference: 'sheet', newLayer: { name: 'T' } })).toMatch(/not shared/);
    expect(off.raster.decodePicture).not.toHaveBeenCalled();

    const later = setup();
    meanwhile.run = () => (later.editor.references = false);
    expect(await later.refused({ reference: 'sheet', newLayer: { name: 'T' } })).toMatch(/not shared/);
  });

  it('writes nothing if the document changed or access ended while it traced', async () => {
    const changed = setup();
    meanwhile.run = () => changed.editor.history++;
    expect(await changed.refused({ layerId: 'paint', targetLayerId: 'lines' })).toMatch(/changed meanwhile/);

    const revoked = setup();
    meanwhile.run = () => (revoked.editor.revoked = true);
    expect(await revoked.refused({ layerId: 'paint', targetLayerId: 'lines' })).toMatch(/turned off/);
  });

  it('refuses to overfill a layer, counting what is on it, and says how many', async () => {
    const strokes = setup(Array.from({ length: 5000 }, (_, i) => dot(`d${i}`)));
    const error = await strokes.refused({ layerId: 'paint', targetLayerId: 'lines' });
    expect(error).toMatch(/5001 strokes/);
    expect(error).toMatch(/crop.*minLength.*detail/s);

    const many = dot('long');
    many.knots = Array.from({ length: 200_000 }, () => many.knots[0]);
    expect(await setup([many]).refused({ layerId: 'paint', targetLayerId: 'lines' })).toMatch(/20000\d points/);
  });

  it('says when there is no ink, or far too much', async () => {
    const t = setup();
    t.raster.readLayer.mockResolvedValueOnce(null);
    expect(await t.refused({ layerId: 'paint', targetLayerId: 'lines' })).toMatch(/No ink.*Nothing was changed/s);
    expect(await t.refused({ layerId: 'paint', targetLayerId: 'lines', minLength: 500 })).toMatch(/No ink.*1 shorter/s);

    const side = 1500;
    const rgba = new Uint8ClampedArray(side * side * 4);
    for (let y = 0; y < side; y += 3) for (let x = 0; x < side; x += 3) rgba[(y * side + x) * 4 + 3] = 255;
    t.raster.readLayer.mockResolvedValueOnce({ x: 0, y: 0, width: side, height: side, rgba });
    expect(await t.refused({ layerId: 'paint', targetLayerId: 'lines' })).toMatch(/250000 line ends.*crop/s);
  });

  it('refuses unclear or unusable arguments without reading anything slow', async () => {
    const t = setup();
    const to = { targetLayerId: 'lines' };
    expect(await t.refused(to)).toMatch(/layerId or reference/);
    expect(await t.refused({ ...to, layerId: 'paint', reference: 'sheet' })).toMatch(/layerId or reference/);
    expect(await t.refused({ layerId: 'paint' })).toMatch(/newLayer or targetLayerId/);
    expect(await t.refused({ layerId: 'paint', targetLayerId: 'lines', newLayer: { name: 'T' } })).toMatch(/newLayer or targetLayerId/);
    expect(await t.refused({ ...to, layerId: 'paint', fit: 'cover' })).toMatch(/reference/);
    expect(await t.refused({ layerId: 'paint', targetLayerId: 'cel-a' })).toMatch(/raster layer/);
    expect(await t.refused({ ...to, layerId: 'lines' })).toMatch(/vector layer/);
    expect(t.raster.readLayer).not.toHaveBeenCalled();
    expect(await t.refused({ ...to, layerId: 'paint', crop: { x: 0, y: 0, width: 5000, height: 10 } })).toMatch(/at most|<=|4096/);
    t.raster.readLayer.mockResolvedValueOnce({ x: 0, y: 0, width: 4097, height: 1, rgba: new Uint8ClampedArray(4097 * 4) });
    expect(await t.refused({ ...to, layerId: 'paint' })).toMatch(/Give a crop/);
  });
});
