import { describe, expect, it, vi } from 'vitest';
import { unzlibSync } from 'fflate';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { MCP_CATALOG, buildMcpToolDefinitions, validateAgainstSchema, getToolSchema } from '../mcpCatalog';
import {
  computeMcpRevision,
  dispatchMcpTool,
  type McpEditorAdapter,
  type McpEditorSnapshot,
} from '../mcpDispatcher';
import { encodeRgbaPng } from '../pngEncode';
import { MCP_TOOL_MODULES } from '../tools';
import { actions as cursorActions } from '../../../components/canvasArea/AgentCursorOverlay';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

function layer(id: string, extra: Partial<LayerItem> = {}): LayerItem {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    collapsed: false,
    parentId: null,
    ...extra,
  } as LayerItem;
}

function timeline(cels: Record<number, string>, currentFrame = 0): AnimationTimeline {
  return {
    fps: 12,
    totalFrames: 24,
    currentFrame,
    cels,
    onionSkin: { enabled: true, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
    isPlaying: false,
    loop: true,
  };
}

function makeAdapter(overrides: Partial<McpEditorAdapter> = {}, snap?: Partial<McpEditorSnapshot>) {
  let history = 1;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1',
    name: 'Test',
    width: 800,
    height: 600,
    colorMode: 'color',
    layers: [
      layer('ink'),
      layer('locked', { locked: true }),
      layer('hidden', { visible: false }),
      layer('folder', { type: 'folder' }),
      layer('in-locked-folder', { parentId: 'locked-folder' }),
      layer('locked-folder', { type: 'folder', locked: true }),
      layer('layer-bg', { name: 'Background' }),
    ],
    activeLayerId: 'ink',
    timeline: null,
    ...snap,
  };
  const adapter: McpEditorAdapter = {
    createCanvas: vi.fn(),
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `h${history}`,
    getHistoryPosition: async () => null,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    renderPreview: async () => ({ width: 2, height: 1, rgba: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 128]), frame: null }),
    drawStrokes: vi.fn(async () => {
      history++;
      return { modified: true };
    }),
    drawShape: vi.fn(async () => ({ modified: true })),
    fillArea: vi.fn(async () => ({ modified: true })),
    transformLayer: vi.fn(async () => ({ modified: true })),
    createLayer: vi.fn(async () => ({ layerId: 'new' })),
    selectLayer: vi.fn(),
    updateLayer: vi.fn(async () => {}),
    selectFrame: vi.fn(async () => ({ activeLayerId: snapshot.activeLayerId })),
    createCel: vi.fn(async (_d, frame) => ({ layerId: 'cel-new', startFrame: frame, duration: 1 })),
    duplicateCel: vi.fn(async () => ({ layerId: 'cel-copy', startFrame: 3, duration: 1 })),
    setTimeline: vi.fn(async () => {}),
    afterAgentEdit: vi.fn(),
    getColors: () => ({
      foreground: '#aa3311',
      background: '#ffffff',
      recent: ['#aa3311'],
      palettes: [
        { id: 'p1', name: 'Skin', active: true, colors: [{ color: '#fadac7', name: 'Light' }] },
        { id: 'p2', name: 'Sky', active: false, colors: [{ color: '#88b8c8' }] },
      ],
    }),
    setColor: vi.fn((_slot, color) => color),
    createPalette: vi.fn((name, colors) => ({
      id: 'p3', name, active: true, colors: colors.map((c: { hex: string }) => ({ color: c.hex })),
    })),
    pickColor: vi.fn(async () => ({ color: '#123456', opacity: 1 })),
    listBrushes: vi.fn(() => []),
    resolveBrush: vi.fn(async (id) =>
      id === 'g-pen' ? { name: 'G-Pen', config: { spacing: 0.05 }, tips: [{ key: 'tip:a', png: 'AAAA' }] } : null
    ),
    drawPath: vi.fn(async () => ({ modified: true })),
    fillPolygon: vi.fn(async () => ({ modified: true })),
    fillGradient: vi.fn(async () => ({ modified: true })),
    paintTransaction: vi.fn(async () => ({ modified: true, entryId: 'painted', changedLayerIds: ['ink'] })),
    adjustLayer: vi.fn(async () => ({ modified: true })),
    editRegion: vi.fn(async () => ({ modified: true })),
    duplicateLayer: vi.fn(async () => ({ layerId: 'copy', name: 'ink Copy' })),
    arrangeLayers: vi.fn(async () => {}),
    mergeLayerDown: vi.fn(async () => {}),
    clearLayer: vi.fn(async () => {}),
    deleteLayer: vi.fn(async () => {}),
    addText: vi.fn(async () => ({ layerId: 'text-1' })),
    deleteCel: vi.fn(async () => {}),
    undoTo: vi.fn(async () => {}),
    // Cast, so that adapter groups added by tool modules need no fakes here.
    groups: {} as McpEditorAdapter['groups'],
    ...overrides,
  };
  return { adapter, snapshot };
}

async function revisionOf(adapter: McpEditorAdapter) {
  return computeMcpRevision(adapter.getSnapshot()!, await adapter.getHistoryKey('doc-1'));
}

const stroke = { color: '#112233', size: 4, points: [{ x: 1, y: 2 }, { x: 10, y: 20, pressure: 0.5 }] };

describe('MCP catalog', () => {
  it('lists every tool with a strict object schema and a description', () => {
    const defs = buildMcpToolDefinitions();
    const linkOnly = new Set(MCP_TOOL_MODULES.filter((tool) => tool.linkOnly).map((tool) => tool.name));
    expect(defs.map((d) => d.name)).toEqual(MCP_CATALOG.map((c) => c.name).filter((name) => !linkOnly.has(name)));
    for (const def of defs) {
      expect(def.description.length).toBeGreaterThan(20);
      expect(def.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('gives every tool its own name, a title and annotations', () => {
    const defs = buildMcpToolDefinitions('link');
    expect(new Set(defs.map((d) => d.name)).size).toBe(defs.length);
    for (const def of defs) {
      expect(def.title, def.name).toBeTruthy();
      expect(def.annotations?.openWorldHint, def.name).toBe(false);
    }
    const flagged = (key: 'readOnlyHint' | 'destructiveHint') => defs.filter((d) => d.annotations?.[key]).map((d) => d.name);
    expect(flagged('readOnlyHint')).toEqual(expect.arrayContaining(['canvas_state', 'canvas_preview', 'color_state']));
    expect(flagged('readOnlyHint')).not.toContain('color_pick');
    expect(flagged('destructiveHint')).toEqual(
      expect.arrayContaining(['layer_delete', 'layer_clear', 'cel_delete', 'layer_merge_down', 'region_edit'])
    );
  });

  it('stays within what the native server accepts', () => {
    const defs = buildMcpToolDefinitions('link');
    expect(defs.length).toBeLessThanOrEqual(96);
    expect(JSON.stringify(defs).length).toBeLessThan(512 * 1024);
    for (const def of defs) expect(def.description.length).toBeLessThan(8 * 1024);
  });

  it('names every tool beside the agent cursor', () => {
    for (const def of buildMcpToolDefinitions('link')) expect(cursorActions[def.name], def.name).toBeTruthy();
  });

  it('dispatches every listed tool (no listed tool falls through as unknown)', async () => {
    const { adapter } = makeAdapter({}, { timeline: timeline({ 0: 'ink' }) });
    for (const entry of MCP_CATALOG) {
      const res = await dispatchMcpTool(ctx, entry.name, {}, adapter);
      const text = res.content[0].type === 'text' ? res.content[0].text : '';
      expect(text).not.toMatch(/Unknown tool/);
    }
  });

  it('rejects unknown fields, wrong types and out-of-range values', () => {
    const schema = getToolSchema('draw_strokes')!;
    const ok = { expectedRevision: 'r1', layerId: 'ink', strokes: [stroke] };
    expect(validateAgainstSchema(ok, schema)).toBeNull();
    expect(validateAgainstSchema({ ...ok, extra: 1 }, schema)).toMatch(/not a known field/);
    expect(validateAgainstSchema({ ...ok, strokes: [{ ...stroke, color: 'red' }] }, schema)).toMatch(/format/);
    expect(validateAgainstSchema({ ...ok, strokes: [{ ...stroke, size: 300 }] }, schema)).toMatch(/at most 256/);
    expect(validateAgainstSchema({ ...ok, strokes: [{ ...stroke, size: 0.5 }] }, schema)).toMatch(/at least 1/);
    expect(validateAgainstSchema({ ...ok, strokes: [] }, schema)).toMatch(/at least 1/);
    expect(
      validateAgainstSchema({ ...ok, strokes: [{ ...stroke, points: [{ x: 1, y: 1, pressure: 2 }] }] }, schema)
    ).toMatch(/at most 1/);
    expect(validateAgainstSchema({ ...ok, strokes: [{ ...stroke, points: [{ x: NaN, y: 1 }] }] }, schema)).toMatch(
      /finite/
    );
    expect(validateAgainstSchema({ frame: 1.5 }, getToolSchema('frame_select')!)).toMatch(/whole number/);
    expect(validateAgainstSchema({ frame: -1 }, getToolSchema('frame_select')!)).toMatch(/at least 0/);
  });
});

describe('dispatchMcpTool', () => {
  it('rejects unknown tools and invalid arguments without touching the editor', async () => {
    const { adapter } = makeAdapter();
    expect((await dispatchMcpTool(ctx, 'run_script', {}, adapter)).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'open_folder', {}, adapter)).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'export_animation_video', {}, adapter)).isError).toBe(true);
    const res = await dispatchMcpTool(ctx, 'draw_strokes', { layerId: 'ink', strokes: [stroke] }, adapter);
    expect(res.isError).toBe(true);
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it('reports state with zero-based frames, cel spans and a revision', async () => {
    const { adapter } = makeAdapter({}, { timeline: timeline({ 0: 'ink', 1: 'ink', 2: 'hidden' }, 0) });
    const res = await dispatchMcpTool(ctx, 'canvas_state', {}, adapter);
    expect(res.isError).toBeFalsy();
    const state = res.structuredContent as any;
    expect(state.revision).toBe(await revisionOf(adapter));
    expect(state.width).toBe(800);
    expect(state.animation.frameIndexing).toBe('zero-based');
    expect(state.animation.cels).toEqual([
      { layerId: 'ink', startFrame: 0, duration: 2 },
      { layerId: 'hidden', startFrame: 2, duration: 1 },
    ]);
    expect(state.layers.find((l: any) => l.id === 'in-locked-folder').locked).toBe(true);
  });

  it('draws on a writable layer, then marks the edit and returns the new revision', async () => {
    const { adapter } = makeAdapter();
    const before = await revisionOf(adapter);
    const res = await dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision: before, layerId: 'ink', strokes: [stroke] }, adapter);
    expect(res.isError).toBeFalsy();
    expect(adapter.drawStrokes).toHaveBeenCalledWith(ctx, 'ink', [
      {
        color: '#112233',
        size: 4,
        opacity: 1,
        points: [
          { x: 1, y: 2, pressure: 1 },
          { x: 10, y: 20, pressure: 0.5 },
        ],
      },
    ], []);
    expect(adapter.afterAgentEdit).toHaveBeenCalledWith('doc-1', ['ink']);
    const after = (res.structuredContent as any).revision;
    expect(after).not.toBe(before);
    expect(after).toBe(await revisionOf(adapter));
  });

  it('sends the cursor only the paths, not the brush settings', async () => {
    const { adapter } = makeAdapter();
    const onCursor = vi.fn();
    const strokes = [
      { ...stroke, tool: 'pencil', color: '#abc123', opacity: 0.8 },
      { ...stroke, tool: 'pen', size: 6 },
      stroke,
    ];
    const result = await dispatchMcpTool(ctx, 'draw_strokes', {
      expectedRevision: await revisionOf(adapter), layerId: 'ink', strokes,
    }, adapter, { onCursor });
    expect(result.isError).toBeFalsy();
    const [steps] = onCursor.mock.calls[0];
    const native = vi.mocked(adapter.drawStrokes).mock.calls[0][2];
    expect(steps).toEqual(native.map(s => s.points));
    expect(native[0]).not.toHaveProperty('tool');
    expect(native[0].opacity).toBeCloseTo(0.52);
    expect(native[1].points[1].pressure).toBeCloseTo(0.85);
    expect(native[2].points[1].pressure).toBe(0.5);
  });

  it('never starts a stroke cursor for invalid, locked or stale requests', async () => {
    const { adapter } = makeAdapter();
    const onCursor = vi.fn();
    const args = { expectedRevision: await revisionOf(adapter), layerId: 'ink', strokes: [stroke] };
    for (const patch of [{ strokes: [{ ...stroke, tool: 'unknown' }] }, { layerId: 'locked' }, { expectedRevision: 'old' }]) {
      const result = await dispatchMcpTool(ctx, 'draw_strokes', { ...args, ...patch }, adapter, { onCursor });
      expect(result.isError).toBe(true);
    }
    expect(onCursor).not.toHaveBeenCalled();
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it('follows the shape drag and the actual fill seed', async () => {
    const { adapter } = makeAdapter();
    const onCursor = vi.fn();
    const start = { x: 14, y: 32 };
    const end = { x: 64, y: 57 };
    await dispatchMcpTool(ctx, 'draw_shape', {
      expectedRevision: await revisionOf(adapter), layerId: 'ink', kind: 'ellipse', start, end,
      mode: 'both', strokeColor: '#ff0000', fillColor: '#eeeeff',
    }, adapter, { onCursor });
    await dispatchMcpTool(ctx, 'fill_area', {
      expectedRevision: await revisionOf(adapter), layerId: 'ink', x: 1, y: 2, color: '#12abcd',
    }, adapter, { onCursor });
    expect(onCursor.mock.calls[0][0]).toEqual([[start, end]]);
    expect(onCursor.mock.calls[1][0]).toEqual([[{ x: 1, y: 2 }]]);
  });

  it('rejects a stale revision', async () => {
    const { adapter } = makeAdapter();
    const res = await dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision: 'r0', layerId: 'ink', strokes: [stroke] }, adapter);
    expect(res.isError).toBe(true);
    expect((res.structuredContent as any).currentRevision).toBe(await revisionOf(adapter));
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it.each([
    ['locked', /locked/],
    ['in-locked-folder', /locked/],
    ['hidden', /hidden/],
    ['folder', /raster/],
    ['layer-bg', /Background/],
    ['missing', /does not exist/],
  ])('refuses to paint on %s and never redirects to another layer', async (layerId, message) => {
    const { adapter } = makeAdapter();
    const res = await dispatchMcpTool(
      ctx,
      'draw_strokes',
      { expectedRevision: await revisionOf(adapter), layerId, strokes: [stroke] },
      adapter
    );
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(message);
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it('draws on a cel that is not shown, and leaves the playhead and the active layer alone', async () => {
    const { adapter, snapshot } = makeAdapter({}, {
      timeline: timeline({ 0: 'other', 1: 'ink' }, 0), layers: [layer('ink'), layer('other')], activeLayerId: 'other',
    });
    const at = [{ x: 0, y: 0 }, { x: 9, y: 0 }, { x: 9, y: 9 }];
    for (const [name, args] of Object.entries({
      draw_strokes: { strokes: [stroke] },
      draw_path: { anchors: at },
      draw_shape: { kind: 'line', start: at[0], end: at[1] },
      fill_area: { x: 1, y: 1 },
      fill_polygon: { points: at },
      gradient_fill: { start: at[0], end: at[1], stops: [{ position: 0, color: '#000000' }, { position: 1, color: '#FFFFFF' }] },
      retouch_stroke: { effect: 'blur', size: 20, points: at },
      region_edit: { region: { shape: 'layer_pixels' }, action: 'clear' },
      layer_adjust: { effect: 'invert' },
      layer_transform: { translateX: 1 },
      layer_clear: {},
    })) {
      const res = await dispatchMcpTool(ctx, name, { expectedRevision: await revisionOf(adapter), layerId: 'ink', ...args }, adapter);
      expect(res.isError, name).toBeFalsy();
    }
    expect(adapter.selectFrame).not.toHaveBeenCalled();
    expect(adapter.selectLayer).not.toHaveBeenCalled();
    expect(snapshot.timeline?.currentFrame).toBe(0);
  });

  it('keeps merging and lifting a region to cels in view', async () => {
    const { adapter } = makeAdapter({}, {
      timeline: timeline({ 0: 'other', 1: 'ink' }, 0), layers: [layer('ink'), layer('other')],
    });
    for (const [name, args] of [
      ['layer_merge_down', {}],
      ['region_edit', { region: { shape: 'layer_pixels' }, action: 'move_to_new_layer' }],
    ] as const) {
      const res = await dispatchMcpTool(ctx, name, { expectedRevision: await revisionOf(adapter), layerId: 'ink', ...args }, adapter);
      expect((res.content[0] as any).text, name).toMatch(/frame_select/);
    }
    expect(adapter.editRegion).not.toHaveBeenCalled();
  });

  it('shapes a tone layer with fills and region edits, but takes no brush to it', async () => {
    const { adapter } = makeAdapter({}, { layers: [layer('dots', { isToneLayer: true })], activeLayerId: 'dots' });
    const at = [{ x: 0, y: 0 }, { x: 9, y: 0 }, { x: 9, y: 9 }];
    const call = async (name: string, args: Record<string, unknown>) =>
      dispatchMcpTool(ctx, name, { expectedRevision: await revisionOf(adapter), layerId: 'dots', ...args }, adapter);
    expect((await call('fill_polygon', { points: at })).isError).toBeFalsy();
    expect((await call('region_edit', { region: { shape: 'layer_pixels' }, action: 'clear' })).isError).toBeFalsy();
    expect((await call('draw_strokes', { strokes: [stroke] })).isError).toBe(true);
    expect((await call('retouch_stroke', { effect: 'blur', size: 20, points: at })).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'batch_edit', {
      expectedRevision: await revisionOf(adapter),
      steps: [{ tool: 'fill_polygon', arguments: { layerId: 'dots', points: at } }],
    }, adapter)).isError).toBeFalsy();
    expect(adapter.paintTransaction).not.toHaveBeenCalled();
  });

  it('turns compact points into point objects for every paint tool that takes them', async () => {
    const { adapter } = makeAdapter();
    const call = async (name: string, args: Record<string, unknown>) =>
      dispatchMcpTool(ctx, name, { expectedRevision: await revisionOf(adapter), layerId: 'ink', ...args }, adapter);
    const at = [[0, 0], [9, 0], [9, 9]];
    await call('draw_strokes', {
      geometry: [{ id: 'lash', points: [[1, 2, 0.5], { x: 3, y: 4 }] }],
      strokes: [{ size: 3, geometryId: 'lash', dx: 10 }],
    });
    expect(vi.mocked(adapter.drawStrokes).mock.calls[0][2][0].points).toEqual([
      { x: 11, y: 2, pressure: 0.5 }, { x: 13, y: 4, pressure: 1 },
    ]);
    await call('fill_polygon', { points: at });
    expect(vi.mocked(adapter.fillPolygon).mock.calls[0][1].points).toEqual(at);
    await call('retouch_stroke', { effect: 'blur', size: 20, points: [[1, 2, 0.25]] });
    expect(vi.mocked(adapter.paintTransaction).mock.calls[0][0].operations[0].params).toMatchObject({
      layerId: 'ink', points: [{ x: 1, y: 2, pressure: 0.25 }],
    });
    await call('region_edit', { region: { shape: 'polygon', points: at }, action: 'clear' });
    expect(vi.mocked(adapter.editRegion).mock.calls[0][2]).toMatchObject({ shape: 'polygon', points: at });
    const bad = await call('draw_strokes', { strokes: [{ size: 3, points: [[1, 2], [3]] }] });
    expect((bad.content[0] as any).text).toMatch(/strokes\[0\]\.points\[1\]/);
    const far = await call('fill_polygon', { points: [[0, 0], [9, 0], [9, 99999]] });
    expect((far.content[0] as any).text).toMatch(/points\[2\]\[1\]/);
  });

  it('describes a point on the wire without keywords some clients reject', () => {
    const wire = JSON.stringify(buildMcpToolDefinitions('link'));
    for (const keyword of ['oneOf', 'prefixItems']) expect(wire).not.toContain(keyword);
  });

  it('refuses writes while the artist is drawing or a dialog is open', async () => {
    const { adapter } = makeAdapter({ getBusyReason: async () => 'The artist is drawing.' });
    const res = await dispatchMcpTool(
      ctx,
      'draw_strokes',
      { expectedRevision: await revisionOf(adapter), layerId: 'ink', strokes: [stroke] },
      adapter
    );
    expect(res.isError).toBe(true);
    expect((res.structuredContent as any).retryable).toBe(true);
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it('refuses calls once another document is active', async () => {
    const { adapter } = makeAdapter({ getActiveDocId: () => 'doc-2' });
    for (const name of ['canvas_state', 'canvas_preview']) {
      const res = await dispatchMcpTool(ctx, name, {}, adapter);
      expect(res.isError).toBe(true);
      expect((res.content[0] as any).text).toMatch(/no longer the active tab/);
    }
  });

  it('refuses a document switch that happens during the busy check', async () => {
    let active = 'doc-1';
    const { adapter } = makeAdapter({
      getActiveDocId: () => active,
      getBusyReason: async () => {
        active = 'doc-2';
        return null;
      },
    });
    const rev = computeMcpRevision(adapter.getSnapshot()!, 'h1');
    const res = await dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision: rev, layerId: 'ink', strokes: [stroke] }, adapter);
    expect(res.isError).toBe(true);
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it('limits the total number of points in one call', async () => {
    const { adapter } = makeAdapter();
    const many = Array.from({ length: 2100 }, (_, i) => ({ x: i, y: i }));
    const res = await dispatchMcpTool(
      ctx,
      'draw_strokes',
      {
        expectedRevision: await revisionOf(adapter),
        layerId: 'ink',
        strokes: [
          { ...stroke, points: many },
          { ...stroke, points: many },
        ],
      },
      adapter
    );
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/4096/);
  });

  it('returns a bounded PNG preview with the sizes needed to map coordinates', async () => {
    const { adapter } = makeAdapter();
    const res = await dispatchMcpTool(ctx, 'canvas_preview', { maxSize: 64 }, adapter);
    expect(res.isError).toBeFalsy();
    const image = res.content.find((c) => c.type === 'image') as any;
    expect(image.mimeType).toBe('image/png');
    const bytes = Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0));
    expect(Array.from(bytes.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    expect(res.structuredContent).toMatchObject({ width: 2, height: 1, documentWidth: 800, documentHeight: 600 });
    expect((await dispatchMcpTool(ctx, 'canvas_preview', { maxSize: 5000 }, adapter)).isError).toBe(true);
  });

  it('reports the frame the preview was rendered at, not a later one', async () => {
    const { adapter, snapshot } = makeAdapter(
      {
        renderPreview: async () => {
          // The artist scrubs to frame 5 while the frame 2 render is in flight.
          snapshot.timeline = timeline({ 2: 'ink' }, 5);
          return { width: 2, height: 1, rgba: new Uint8Array(8), frame: 2 };
        },
      },
      { timeline: timeline({ 2: 'ink' }, 2) }
    );
    const res = await dispatchMcpTool(ctx, 'canvas_preview', {}, adapter);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ frame: 2 });
  });

  it('frame_select returns the layer the frame selected, before React renders it', async () => {
    const { adapter } = makeAdapter(
      { selectFrame: vi.fn(async () => ({ activeLayerId: 'cel-b' })) },
      { timeline: timeline({ 0: 'ink', 3: 'cel-b' }), activeLayerId: 'ink' }
    );
    const res = await dispatchMcpTool(ctx, 'frame_select', { frame: 3 }, adapter);
    expect(res.isError).toBeFalsy();
    expect(adapter.selectFrame).toHaveBeenCalledWith('doc-1', 3);
    expect(res.structuredContent).toMatchObject({ currentFrame: 3, activeLayerId: 'cel-b', celLayerId: 'cel-b' });
  });

  it('frame_select reports a failure to make the cel active', async () => {
    const { adapter } = makeAdapter(
      { selectFrame: vi.fn(async () => Promise.reject(new Error('engine gone'))) },
      { timeline: timeline({ 0: 'ink' }) }
    );
    const res = await dispatchMcpTool(ctx, 'frame_select', { frame: 0 }, adapter);
    expect(res.isError).toBe(true);
  });

  it('reports a timeline edit that native history rejected as an error', async () => {
    const { adapter } = makeAdapter(
      { setTimeline: vi.fn(async () => Promise.reject(new Error('history push failed'))) },
      { timeline: timeline({ 0: 'ink', 1: 'ink' }) }
    );
    const rev = await revisionOf(adapter);
    const res = await dispatchMcpTool(ctx, 'timeline_set_fps', { expectedRevision: rev, fps: 24 }, adapter);
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/history push failed/);
    expect(adapter.afterAgentEdit).not.toHaveBeenCalled();
  });

  it('waits for the cel commit before answering', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { adapter } = makeAdapter(
      {
        createCel: vi.fn(async (_d: string, frame: number) => {
          await gate;
          return { layerId: 'cel-new', startFrame: frame, duration: 1 };
        }),
      },
      { timeline: timeline({ 0: 'ink' }) }
    );
    let done = false;
    const pending = dispatchMcpTool(ctx, 'cel_create', { expectedRevision: await revisionOf(adapter), frame: 4 }, adapter).then(
      (r) => {
        done = true;
        return r;
      }
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);
    expect(adapter.afterAgentEdit).not.toHaveBeenCalled();
    release();
    const res = await pending;
    expect(res.structuredContent).toMatchObject({ layerId: 'cel-new', startFrame: 4 });
    expect(adapter.afterAgentEdit).toHaveBeenCalled();
  });

  it('retimes holds with the shared animation helpers', async () => {
    const { adapter } = makeAdapter({}, { timeline: timeline({ 0: 'ink', 1: 'other' }), layers: [layer('ink'), layer('other')] });
    const res = await dispatchMcpTool(ctx, 'cel_hold', { expectedRevision: await revisionOf(adapter), frame: 0, duration: 3 }, adapter);
    expect(res.isError).toBeFalsy();
    const next = (adapter.setTimeline as any).mock.calls[0][1] as AnimationTimeline;
    expect(next.cels).toEqual({ 0: 'ink', 1: 'ink', 2: 'ink', 3: 'other' });
    expect(res.structuredContent).toMatchObject({ startFrame: 0, duration: 3 });
  });

  it('moves cels and refuses frames without a cel', async () => {
    const { adapter } = makeAdapter({}, { timeline: timeline({ 0: 'ink' }), layers: [layer('ink')] });
    const rev = await revisionOf(adapter);
    const moved = await dispatchMcpTool(ctx, 'cel_move', { expectedRevision: rev, frame: 0, toFrame: 5 }, adapter);
    expect(moved.isError).toBeFalsy();
    expect((adapter.setTimeline as any).mock.calls[0][1].cels).toEqual({ 5: 'ink' });
    const empty = await dispatchMcpTool(ctx, 'cel_duplicate', { expectedRevision: rev, frame: 9 }, adapter);
    expect(empty.isError).toBe(true);
  });

  it('refuses animation tools when the timeline is off', async () => {
    const { adapter } = makeAdapter();
    const res = await dispatchMcpTool(ctx, 'cel_create', { expectedRevision: await revisionOf(adapter), frame: 0 }, adapter);
    expect(res.isError).toBe(true);
    expect(adapter.createCel).not.toHaveBeenCalled();
  });

  it('never lets an agent unlock or edit a locked layer', async () => {
    const { adapter } = makeAdapter();
    const rev = await revisionOf(adapter);
    expect((await dispatchMcpTool(ctx, 'layer_update', { expectedRevision: rev, layerId: 'ink', locked: false }, adapter)).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'layer_update', { expectedRevision: rev, layerId: 'locked', name: 'x' }, adapter)).isError).toBe(true);
    expect(adapter.updateLayer).not.toHaveBeenCalled();
  });

  it('does not switch layers or frames under the artist\'s pen', async () => {
    const { adapter } = makeAdapter({ getBusyReason: async () => 'The artist is drawing.' }, { timeline: timeline({ 0: 'ink' }) });
    expect((await dispatchMcpTool(ctx, 'layer_select', { layerId: 'ink' }, adapter)).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'frame_select', { frame: 1 }, adapter)).isError).toBe(true);
    expect(adapter.selectLayer).not.toHaveBeenCalled();
    expect(adapter.selectFrame).not.toHaveBeenCalled();
  });

  it('creates layers only outside locked folders', async () => {
    const { adapter } = makeAdapter();
    const rev = await revisionOf(adapter);
    const blocked = await dispatchMcpTool(ctx, 'layer_create', { expectedRevision: rev, name: 'A', aboveLayerId: 'in-locked-folder' }, adapter);
    expect(blocked.isError).toBe(true);
    const ok = await dispatchMcpTool(ctx, 'layer_create', { expectedRevision: rev, name: ' Sketch ', aboveLayerId: 'locked' }, adapter);
    expect(ok.isError).toBeFalsy();
    expect(adapter.createLayer).toHaveBeenCalledWith('doc-1', 'Sketch', 'locked', 'raster');
  });

  it('does not change the revision when only selecting a frame or layer', async () => {
    const { adapter, snapshot } = makeAdapter({}, { timeline: timeline({ 0: 'ink' }) });
    const before = await revisionOf(adapter);
    snapshot.timeline = { ...snapshot.timeline!, currentFrame: 3 };
    snapshot.activeLayerId = 'hidden';
    expect(await revisionOf(adapter)).toBe(before);
  });
});

describe('encodeRgbaPng', () => {
  it('writes a valid PNG whose pixels round-trip', () => {
    const rgba = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const png = encodeRgbaPng(3, 1, rgba);
    expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer);
    expect(view.getUint32(16)).toBe(3);
    expect(view.getUint32(20)).toBe(1);
    const idatLen = view.getUint32(33);
    const idat = png.slice(41, 41 + idatLen);
    expect(Array.from(unzlibSync(idat))).toEqual([0, ...rgba]);
    expect(() => encodeRgbaPng(2, 2, rgba)).toThrow();
  });
});

describe('colour tools', () => {
  const run = async (name: string, args: Record<string, unknown>, adapter: McpEditorAdapter) =>
    dispatchMcpTool(ctx, name, args, adapter);

  it('paints with the current foreground colour when none is given', async () => {
    const { adapter } = makeAdapter();
    const base = { expectedRevision: await revisionOf(adapter), layerId: 'ink' };
    await run('draw_shape', { ...base, kind: 'ellipse', mode: 'both', start: { x: 0, y: 0 }, end: { x: 9, y: 9 } }, adapter);
    expect(adapter.drawShape).toHaveBeenCalledWith('doc-1', expect.objectContaining({ strokeColor: '#AA3311', fillColor: '#AA3311' }));
    await run('fill_area', { ...base, x: 1, y: 1 }, adapter);
    expect(adapter.fillArea).toHaveBeenCalledWith('doc-1', expect.objectContaining({ color: '#AA3311' }));
    await run('draw_strokes', { ...base, strokes: [{ size: 4, points: [{ x: 1, y: 1 }] }] }, adapter);
    expect(adapter.drawStrokes).toHaveBeenCalledWith(ctx, 'ink', [expect.objectContaining({ color: '#AA3311' })], []);
  });

  it('sets, picks and lists colours without changing the document', async () => {
    const { adapter } = makeAdapter();
    expect((await run('color_set', {}, adapter)).isError).toBe(true);
    await run('color_set', { foreground: '#00FF00' }, adapter);
    expect(adapter.setColor).toHaveBeenCalledWith('foreground', '#00FF00');

    const picked = await run('color_pick', { x: 3, y: 4, layerId: 'ink', use: 'background' }, adapter);
    expect(picked.structuredContent).toMatchObject({ color: '#123456', opacity: 1 });
    expect(adapter.setColor).toHaveBeenLastCalledWith('background', '#123456');
    expect((await run('color_pick', { x: 800, y: 4 }, adapter)).isError).toBe(true);

    const state = (await run('color_state', {}, adapter)).structuredContent!;
    expect(state).toMatchObject({ foreground: '#aa3311', palette: { id: 'p1' }, palettes: [{ count: 1 }, { count: 1 }] });
    expect((await run('color_state', { paletteId: 'p2' }, adapter)).structuredContent).toMatchObject({ palette: { name: 'Sky' } });
    expect((await run('color_state', { paletteId: 'nope' }, adapter)).isError).toBe(true);
    expect(adapter.afterAgentEdit).not.toHaveBeenCalled();
  });

  it('does not make a transparent spot the current colour', async () => {
    const { adapter } = makeAdapter({ pickColor: async () => ({ color: '#000000', opacity: 0 }) });
    await run('color_pick', { x: 1, y: 1, use: 'foreground' }, adapter);
    expect(adapter.setColor).not.toHaveBeenCalled();
  });

  it('does not change the colour under the artist\'s pen', async () => {
    const { adapter } = makeAdapter({ getBusyReason: async () => 'The artist is drawing.' });
    expect((await run('color_set', { foreground: '#00FF00' }, adapter)).isError).toBe(true);
    expect(adapter.setColor).not.toHaveBeenCalled();
  });

  it('saves a palette and says so when there is no room', async () => {
    const { adapter } = makeAdapter();
    const args = { name: ' Fox ', colors: [{ color: '#D2691E', name: 'Fur' }] };
    expect((await run('palette_create', args, adapter)).structuredContent).toMatchObject({ paletteId: 'p3', name: 'Fox' });
    expect(adapter.createPalette).toHaveBeenCalledWith('Fox', [{ hex: '#D2691E', name: 'Fur' }]);
    const full = makeAdapter({ createPalette: () => null }).adapter;
    expect((await run('palette_create', args, full)).isError).toBe(true);
  });
});

describe('painting tools', () => {
  it('erases, sprays softly and paints with a named brush', async () => {
    const { adapter } = makeAdapter();
    const points = [{ x: 1, y: 1 }];
    const res = await dispatchMcpTool(ctx, 'draw_strokes', {
      expectedRevision: await revisionOf(adapter),
      layerId: 'ink',
      strokes: [
        { tool: 'eraser', size: 9, points },
        { tool: 'airbrush', size: 80, color: '#00aaff', points },
        { brushId: 'g-pen', size: 12, points },
      ],
    }, adapter);
    expect(res.isError).toBeFalsy();
    const [, , strokes, tips] = vi.mocked(adapter.drawStrokes).mock.calls[0];
    expect(strokes[0]).toMatchObject({ eraser: true });
    expect(strokes[1]).toMatchObject({ hardness: 0, flow: 0.2, color: '#00AAFF' });
    expect(strokes[2]).toMatchObject({ brush: { spacing: 0.05 } });
    expect(strokes[0].brush).toBeUndefined();
    expect(tips).toEqual([{ key: 'tip:a', png: 'AAAA' }]);
  });

  it('refuses a brush that does not exist before painting anything', async () => {
    const { adapter } = makeAdapter();
    const res = await dispatchMcpTool(ctx, 'draw_strokes', {
      expectedRevision: await revisionOf(adapter), layerId: 'ink', strokes: [{ brushId: 'gone', size: 4, points: [{ x: 1, y: 1 }] }],
    }, adapter);
    expect(res.isError).toBe(true);
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });

  it('checks that a region has what its shape needs', async () => {
    const { adapter } = makeAdapter();
    const base = { expectedRevision: await revisionOf(adapter), layerId: 'ink', action: 'clear' };
    for (const region of [{ shape: 'rectangle', x: 1 }, { shape: 'polygon' }, { shape: 'magic_wand', x: 1 }]) {
      expect((await dispatchMcpTool(ctx, 'region_edit', { ...base, region }, adapter)).isError).toBe(true);
    }
    expect(adapter.editRegion).not.toHaveBeenCalled();
    await dispatchMcpTool(ctx, 'region_edit', { ...base, region: { shape: 'layer_pixels', feather: 3 } }, adapter);
    expect(adapter.editRegion).toHaveBeenCalledWith(
      'doc-1', 'ink', { shape: 'layer_pixels', expand: 0, feather: 3, invert: false }, { kind: 'clear' }
    );
  });

  it('turns adjustments into native operations and asks for missing values', async () => {
    const { adapter } = makeAdapter();
    const base = { expectedRevision: await revisionOf(adapter), layerId: 'ink' };
    expect((await dispatchMcpTool(ctx, 'layer_adjust', { ...base, effect: 'hue_saturation' }, adapter)).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'layer_adjust', { ...base, effect: 'levels', inBlack: 200, inWhite: 100 }, adapter)).isError).toBe(true);
    await dispatchMcpTool(ctx, 'layer_adjust', { ...base, effect: 'hue_saturation', hue: 40 }, adapter);
    expect(adapter.adjustLayer).toHaveBeenCalledWith(
      'doc-1', 'ink', { category: 'tonal', tonal: { kind: 'hue-saturation', hue: 40, saturation: 0, luminosity: 0 } }, null
    );
  });

  it.each(['draw_path', 'fill_polygon', 'gradient_fill', 'retouch_stroke', 'region_edit', 'layer_adjust', 'layer_clear'])(
    '%s never touches locked, hidden or Background layers',
    async (name) => {
      const { adapter } = makeAdapter();
      const at = [{ x: 0, y: 0 }, { x: 9, y: 0 }, { x: 9, y: 9 }];
      const extra: Record<string, unknown> = {
        draw_path: { anchors: at }, fill_polygon: { points: at }, layer_clear: {},
        gradient_fill: { start: at[0], end: at[1], stops: [{ position: 0, color: '#000000' }, { position: 1, color: '#FFFFFF' }] },
        retouch_stroke: { effect: 'blur', size: 20, points: at },
        region_edit: { region: { shape: 'layer_pixels' }, action: 'clear' },
        layer_adjust: { effect: 'invert' },
      };
      const expectedRevision = await revisionOf(adapter);
      for (const layerId of ['locked', 'hidden', 'in-locked-folder', 'folder', 'layer-bg']) {
        const res = await dispatchMcpTool(ctx, name, { expectedRevision, layerId, ...(extra[name] as object) }, adapter);
        expect(res.isError, `${name} on ${layerId}`).toBe(true);
      }
      expect((await dispatchMcpTool(ctx, name, { expectedRevision, layerId: 'ink', ...(extra[name] as object) }, adapter)).isError).toBeFalsy();
    }
  );
});

describe('layer and timeline tools', () => {
  const layers = [
    layer('line'), layer('group', { type: 'folder' }), layer('flat', { parentId: 'group' }), layer('sketch'),
    layer('locked', { locked: true }), layer('cel'), layer('layer-bg'),
  ];
  const setup = (over: Partial<McpEditorAdapter> = {}) => makeAdapter(over, { layers, timeline: timeline({ 0: 'cel', 1: 'cel' }) });
  const call = async (adapter: McpEditorAdapter, name: string, args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, name, { expectedRevision: await revisionOf(adapter), ...args }, adapter);

  it('moves layers into folders but never under the Background or into themselves', async () => {
    const { adapter } = setup();
    expect((await call(adapter, 'layer_move', { layerId: 'line', targetLayerId: 'group', position: 'inside' })).isError).toBeFalsy();
    const [, moved] = vi.mocked(adapter.arrangeLayers).mock.calls[0];
    expect(moved.find((l) => l.id === 'line')?.parentId).toBe('group');
    for (const args of [
      { layerId: 'line', targetLayerId: 'layer-bg', position: 'below' },
      { layerId: 'layer-bg', targetLayerId: 'line', position: 'above' },
      { layerId: 'group', targetLayerId: 'flat', position: 'above' },
      { layerId: 'line', targetLayerId: 'sketch', position: 'inside' },
      { layerId: 'locked', targetLayerId: 'line', position: 'above' },
    ]) {
      expect((await call(adapter, 'layer_move', args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(adapter.arrangeLayers).toHaveBeenCalledTimes(1);
  });

  it('deletes only unlocked layers that are not cels, and keeps something to draw on', async () => {
    const { adapter } = setup();
    for (const layerId of ['locked', 'cel', 'layer-bg']) {
      expect((await call(adapter, 'layer_delete', { layerId })).isError, layerId).toBe(true);
    }
    expect((await call(adapter, 'layer_delete', { layerId: 'group' })).structuredContent).toMatchObject({ deletedLayerIds: ['group', 'flat'] });
    const lone = makeAdapter({}, { layers: [layer('ink'), layer('layer-bg')] }).adapter;
    expect((await call(lone, 'layer_delete', { layerId: 'ink' })).isError).toBe(true);
    expect(lone.deleteLayer).not.toHaveBeenCalled();
  });

  it('merges only into a paintable neighbour', async () => {
    const { adapter } = setup();
    expect((await call(adapter, 'layer_merge_down', { layerId: 'sketch' })).isError).toBe(true);
    expect((await call(adapter, 'layer_merge_down', { layerId: 'line' })).isError).toBe(true);
    expect(adapter.mergeLayerDown).not.toHaveBeenCalled();
    const flat = makeAdapter({}, { layers: [layer('a'), layer('b'), layer('layer-bg')] }).adapter;
    expect((await call(flat, 'layer_merge_down', { layerId: 'a' })).structuredContent).toMatchObject({ layerId: 'b' });
    expect((await call(flat, 'layer_merge_down', { layerId: 'b' })).isError).toBe(true);
  });

  it('transforms a folder as one, and only when every layer in it can move', async () => {
    const group = [layer('head', { type: 'folder' }), layer('hair', { parentId: 'head' }), layer('face', { parentId: 'head' }), layer('layer-bg')];
    const { adapter } = makeAdapter({}, { layers: group });
    expect((await call(adapter, 'layer_transform', { layerId: 'head', rotationDegrees: 5 })).isError).toBeFalsy();
    expect(vi.mocked(adapter.transformLayer).mock.calls[0][1].layerIds).toEqual(['hair', 'face']);
    expect(adapter.afterAgentEdit).toHaveBeenCalledWith('doc-1', ['hair', 'face']);
    expect((await call(adapter, 'layer_transform', { layerId: 'head', region: { shape: 'layer_pixels' } })).isError).toBe(true);
    const held = makeAdapter({}, { layers: [group[0], group[1], layer('face', { parentId: 'head', locked: true }), group[3]] }).adapter;
    expect((await call(held, 'layer_transform', { layerId: 'head' })).isError).toBe(true);
    expect(held.transformLayer).not.toHaveBeenCalled();
  });

  it('writes text in the current colour and lets agents tidy their text away', async () => {
    const { adapter } = makeAdapter({}, { layers: [layer('ink'), layer('note', { type: 'text' }), layer('layer-bg')] });
    expect((await call(adapter, 'text_add', { text: '  ', x: 1, y: 1 })).isError).toBe(true);
    const res = await call(adapter, 'text_add', { text: 'ミカ', x: 4, y: 5, vertical: true, outlineColor: '#ffffff' });
    expect(res.structuredContent).toMatchObject({ layerId: 'text-1' });
    expect(adapter.addText).toHaveBeenCalledWith('doc-1', expect.objectContaining({ color: '#AA3311', vertical: true, size: 36, outline: { color: '#FFFFFF', width: 3 } }));
    expect((await call(adapter, 'layer_delete', { layerId: 'note' })).isError).toBeFalsy();
  });

  it('sets blending and clipping, with pass-through for folders only', async () => {
    const { adapter } = setup();
    await call(adapter, 'layer_update', { layerId: 'flat', blendMode: 'multiply', clipped: true, alphaLocked: false });
    expect(adapter.updateLayer).toHaveBeenCalledWith('doc-1', 'flat', { blendMode: 'multiply', clipped: true, alphaLocked: false });
    expect((await call(adapter, 'layer_update', { layerId: 'flat', blendMode: 'pass-through' })).isError).toBe(true);
  });

  it('does not cut a cel off when shortening the animation', async () => {
    const { adapter } = setup();
    expect((await call(adapter, 'timeline_set_length', { frames: 1 })).isError).toBe(true);
    expect((await call(adapter, 'timeline_set_length', { frames: 2 })).isError).toBeFalsy();
    expect(vi.mocked(adapter.setTimeline).mock.calls[0][1].totalFrames).toBe(2);
    await call(adapter, 'cel_delete', { frame: 1 });
    expect(adapter.deleteCel).toHaveBeenCalledWith('doc-1', 0, 'main');
  });

  it('previews another frame or a crop and maps the crop back to the document', async () => {
    const renderPreview = vi.fn(async () => ({ width: 100, height: 50, rgba: new Uint8Array(100 * 50 * 4), frame: 5 }));
    const { adapter } = setup({ renderPreview });
    const crop = { x: 200, y: 100, width: 400, height: 200 };
    const res = await dispatchMcpTool(ctx, 'canvas_preview', { frame: 5, crop }, adapter);
    expect(renderPreview).toHaveBeenCalledWith('doc-1', 512, { frame: 5, crop });
    expect(res.structuredContent).toMatchObject({ scale: 0.25, frame: 5, crop });
    expect(res.content[1]).toMatchObject({ text: expect.stringContaining('add (200, 100)') });
    expect((await dispatchMcpTool(ctx, 'canvas_preview', { frame: 24 }, adapter)).isError).toBe(true);
    expect((await dispatchMcpTool(ctx, 'canvas_preview', { crop: { ...crop, x: 700 } }, adapter)).isError).toBe(true);
  });
});

describe('canvas_state with more layers than one answer lists', () => {
  // Stacked as the layer panel shows them: a note on top, 400 drawings, then the scenery and paper.
  const cels = Array.from({ length: 400 }, (_, i) => `cel-${i}`);
  const layers = [layer('note'), ...[...cels].reverse().map((id) => layer(id)), layer('scenery'), layer('layer-bg')];
  const animation = { ...timeline(Object.fromEntries(cels.map((id, i) => [i, id])), 250), totalFrames: 400 };
  const state = async (args: Record<string, unknown>, activeLayerId = 'cel-250') => {
    const { adapter } = makeAdapter({}, { layers, timeline: animation, activeLayerId });
    return (await dispatchMcpTool(ctx, 'canvas_state', args, adapter)).structuredContent as any;
  };
  const ids = (s: any): string[] => s.layers.map((l: any) => l.id);

  it('lists what is not a cel and the drawings around the playhead first, in stacking order', async () => {
    const first = await state({});
    const listed = ids(first);
    expect(listed).toEqual(expect.arrayContaining(['note', 'scenery', 'layer-bg', 'cel-250', 'cel-200', 'cel-300']));
    expect(listed).toHaveLength(300);
    expect(listed).toEqual(layers.map((l) => l.id).filter((id) => listed.includes(id)));
    expect(first.layersTruncated).toMatch(/103 more.*layersFrom 300/);
  });

  it('reads the rest from where the first answer stopped', async () => {
    const [first, rest] = [await state({}), await state({ layersFrom: 300 })];
    expect(new Set([...ids(first), ...ids(rest)]).size).toBe(layers.length);
    expect(ids(rest)).toHaveLength(103);
    expect(rest.layersTruncated).toBe(false);
  });

  it('keeps the active layer in the first answer, however far its frame is', async () => {
    expect(ids(await state({}, 'cel-0'))).toContain('cel-0');
  });
});

describe('batch_edit', () => {
  const run = async (adapter: McpEditorAdapter, steps: unknown[], expectedRevision?: string, extra: object = {}) =>
    dispatchMcpTool(ctx, 'batch_edit', { expectedRevision: expectedRevision ?? await revisionOf(adapter), steps, ...extra }, adapter);
  const strokes = [stroke];

  it('carries the revision along and reuses layers by name', async () => {
    let made = 0;
    const { adapter, snapshot } = makeAdapter({
      createLayer: vi.fn(async (_d, name) => {
        const id = `new-${++made}`;
        snapshot.layers = [layer(id, { name }), ...snapshot.layers];
        return { layerId: id };
      }),
    });
    const res = await run(adapter, [
      { tool: 'layer_create', arguments: { name: 'Line', aboveLayerId: null }, as: 'line' },
      { tool: 'layer_create', arguments: { name: 'Flat', aboveLayerId: null }, as: 'flat' },
      { tool: 'draw_strokes', arguments: { layerId: '$line', strokes } },
      { tool: 'fill_area', arguments: { layerId: '$flat', boundaryLayerId: '$line', x: 5, y: 5, color: '#FF0000', expand: 2 } },
    ]);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ applied: 4, layers: { line: 'new-1', flat: 'new-2' } });
    expect(res.structuredContent!.revision).toBe(await revisionOf(adapter));
    expect(vi.mocked(adapter.drawStrokes).mock.calls[0][1]).toBe('new-1');
    expect(adapter.fillArea).toHaveBeenCalledWith('doc-1', expect.objectContaining({ layerId: 'new-2', boundaryLayerId: 'new-1', expand: 2 }));
  });

  it('stops at the first failing step and says what was kept', async () => {
    const { adapter } = makeAdapter();
    const res = await run(adapter, [
      { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes } },
      { tool: 'layer_clear', arguments: { layerId: 'locked' } },
      { tool: 'layer_clear', arguments: { layerId: 'ink' } },
    ], undefined, { atomic: false });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ applied: 1, total: 3, error: expect.stringMatching(/Step 2 \(layer_clear\).*locked/) });
    expect(adapter.clearLayer).not.toHaveBeenCalled();
    expect((await run(adapter, [{ tool: 'layer_clear', arguments: { layerId: '$gone' } }])).structuredContent).toMatchObject({ applied: 0, error: expect.stringContaining('gone') });
  });

  it('checks the first revision and each step\'s own arguments, and cannot nest', async () => {
    const { adapter } = makeAdapter();
    expect((await run(adapter, [{ tool: 'layer_clear', arguments: { layerId: 'ink' } }], 'stale')).isError).toBe(true);
    expect((await run(adapter, [{ tool: 'layer_clear', arguments: { layerId: 'ink', extra: 1 } }])).isError).toBe(true);
    for (const tool of ['batch_edit', 'agent_undo', 'canvas_new']) {
      expect((await run(adapter, [{ tool, arguments: {} }])).isError, tool).toBe(true);
    }
    expect(adapter.clearLayer).not.toHaveBeenCalled();
  });
});

describe('agent_undo', () => {
  /**
   * A history like the native one: `index:entryId:length`, a baseline below the first edit, and a
   * limit past which the oldest entry is dropped. `perCall` edits are committed by one stroke call.
   */
  function withHistory(docId: string, { limit = Infinity, empty = false, perCall = 1, fail = false } = {}) {
    const entries = empty ? [] : ['open'];
    let index = entries.length - 1;
    const commit = (id: string) => {
      if (entries.length === 0) entries.push('open');
      entries.splice(index < 0 ? 1 : index + 1, Infinity, id);
      while (entries.length > limit) entries.shift();
      index = entries.length - 1;
    };
    let edits = 0;
    let inputs = 0;
    const { adapter } = makeAdapter({
      getArtistInputCount: () => inputs,
      paintTransaction: vi.fn(async () => {
        commit(`agent-${++edits}`);
        return { modified: true, entryId: entries[index], changedLayerIds: ['ink'] };
      }),
      isDocumentDirty: () => false,
      markDocumentClean: vi.fn(),
      getActiveDocId: () => docId,
      getHistoryKey: async () => `${index}:${entries[index] ?? ''}:${entries.length}`,
      getHistoryPosition: async (_doc, id) => (entries.includes(id) ? entries.indexOf(id) : null),
      drawStrokes: async () => {
        for (let i = 0; i < perCall; i++) commit(`agent-${++edits}`);
        if (fail) throw new Error('The engine stopped.');
        return { modified: true };
      },
      undoTo: vi.fn(async (_doc, to) => void (index = to)),
    }, { docId });
    const own = { ...ctx, docId };
    const revision = async () => computeMcpRevision(adapter.getSnapshot()!, await adapter.getHistoryKey(docId));
    return {
      adapter,
      commit,
      position: () => index,
      current: () => entries[index],
      artist: (count: number) => Array.from({ length: count }, (_, i) => commit(`artist-${i + 1}`)),
      touch: () => void inputs++,
      run: async (steps: unknown[], extra: object = {}) =>
        dispatchMcpTool(own, 'batch_edit', { expectedRevision: await revision(), steps, ...extra }, adapter),
      draw: async () => dispatchMcpTool(own, 'draw_strokes', { expectedRevision: await revision(), layerId: 'ink', strokes: [stroke] }, adapter),
      batch: async (count: number) => dispatchMcpTool(own, 'batch_edit', {
        expectedRevision: await revision(),
        atomic: false,
        steps: Array.from({ length: count }, () => ({ tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [stroke] } })),
      }, adapter),
      undo: async () => dispatchMcpTool(own, 'agent_undo', { expectedRevision: await revision() }, adapter),
    };
  }

  const paint = { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [stroke] } };
  const select = { tool: 'color_set', arguments: { foreground: '#000000' } };
  const clear = (layerId: string) => ({ tool: 'layer_clear', arguments: { layerId } });

  describe('an atomic batch', () => {
    it('publishes paint steps in one native transaction that agent_undo takes back as one', async () => {
      const h = withHistory('atomic-paint');
      const res = await h.run([paint, { tool: 'fill_polygon', arguments: { layerId: 'ink', points: [[0, 0], [9, 0], [9, 9]] } }]);
      expect(res.structuredContent).toMatchObject({ applied: 2, total: 2 });
      expect(h.adapter.paintTransaction).toHaveBeenCalledTimes(1);
      expect(vi.mocked(h.adapter.paintTransaction).mock.calls[0][0]).toMatchObject({
        historyKey: '0:open:1',
        operations: [{ tool: 'draw_strokes' }, { tool: 'fill_polygon', params: { points: [[0, 0], [9, 0], [9, 9]] } }],
      });
      expect(h.position()).toBe(1);
      expect((await h.undo()).isError).toBeFalsy();
      expect(h.position()).toBe(0);
    });

    it('leaves nothing when the native commit refuses', async () => {
      const h = withHistory('atomic-refused');
      vi.mocked(h.adapter.paintTransaction).mockRejectedValueOnce('Step 2: Too many changed tiles; split the batch');
      const res = await h.run([paint, paint]);
      expect(res.structuredContent).toMatchObject({ applied: 0, error: expect.stringMatching(/Step 2.*Nothing was changed/) });
      expect(h.adapter.afterAgentEdit).not.toHaveBeenCalled();
      expect((await h.undo()).isError).toBe(true);
    });

    it('checks every step before the first one runs, in either mode', async () => {
      const h = withHistory('atomic-preflight');
      const bad = { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [{ size: 2, geometryId: 'gone' }] } };
      for (const atomic of [true, false]) {
        const res = await h.run([paint, clear('ink'), bad], { atomic });
        expect(res.structuredContent).toMatchObject({ applied: 0, error: expect.stringMatching(/Step 3.*gone.*Nothing was changed/) });
      }
      expect(h.position()).toBe(0);
      expect(h.adapter.clearLayer).not.toHaveBeenCalled();
    });

    it('takes back its own steps when a later one fails', async () => {
      const h = withHistory('atomic-rollback');
      const res = await h.run([paint, paint, clear('locked')]);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ applied: 0, total: 3, layers: {} });
      expect(res.structuredContent!.error).toMatch(/Step 3 \(layer_clear\).*locked.*Nothing was changed/);
      expect(res.structuredContent!.revision).toBe(computeMcpRevision(h.adapter.getSnapshot()!, await h.adapter.getHistoryKey('atomic-rollback')));
      expect(h.position()).toBe(0);
      expect(h.adapter.markDocumentClean).toHaveBeenCalledWith('atomic-rollback');
      expect((await h.undo()).isError, 'nothing of the batch is left to undo').toBe(true);
    });

    it('leaves a document unsaved when the artist did anything during the batch', async () => {
      const h = withHistory('atomic-touched');
      vi.mocked(h.adapter.paintTransaction).mockRejectedValue(new Error('unused'));
      vi.mocked(h.adapter.clearLayer).mockImplementationOnce(async () => {
        h.touch();
        throw new Error('The engine stopped.');
      });
      const res = await h.run([clear('ink')]);
      expect(res.structuredContent!.error).toMatch(/Nothing was changed/);
      expect(h.adapter.markDocumentClean).not.toHaveBeenCalled();
    });

    it('reports a single retouch the engine refused as having changed nothing', async () => {
      const h = withHistory('retouch-refused');
      vi.mocked(h.adapter.paintTransaction).mockRejectedValueOnce('Step 1: Retouch stroke is too large; split it');
      const res = await h.run([{ tool: 'retouch_stroke', arguments: { layerId: 'ink', effect: 'blur', size: 9, points: [[1, 1]] } }], { atomic: false });
      expect(res.structuredContent!.error).toMatch(/nothing was changed: Retouch stroke is too large/);
      expect((await h.undo()).isError).toBe(true);
    });

    it('does not call a document saved that had changes before the batch', async () => {
      const h = withHistory('atomic-dirty');
      h.adapter.isDocumentDirty = () => true;
      await h.run([paint, clear('locked')]);
      expect(h.position()).toBe(0);
      expect(h.adapter.markDocumentClean).not.toHaveBeenCalled();
    });

    it('keeps what it did, and the artist\'s stroke, when the artist drew in between', async () => {
      const h = withHistory('atomic-artist');
      vi.mocked(h.adapter.clearLayer).mockImplementationOnce(async () => {
        h.artist(1);
        h.touch();
        throw new Error('The layer changed.');
      });
      const res = await h.run([paint, paint, clear('ink')]);
      expect(res.structuredContent).toMatchObject({ applied: 2 });
      expect(res.structuredContent!.error).toMatch(/2 step\(s\) were applied and stay: the artist changed the drawing/);
      expect(h.current()).toBe('artist-1');
      expect(h.adapter.undoTo).not.toHaveBeenCalled();
    });

    it('leaves everything when the artist has done something since', async () => {
      const h = withHistory('atomic-input');
      vi.mocked(h.adapter.clearLayer).mockImplementationOnce(async () => {
        h.touch();
        throw new Error('The engine stopped.');
      });
      const res = await h.run([paint, clear('ink')]);
      expect(res.structuredContent!.error).toMatch(/1 step\(s\) were applied and stay: the artist is working/);
      expect(h.adapter.undoTo).not.toHaveBeenCalled();
      expect(h.position()).toBe(1);
    });

    it('names the steps that stay because the undo history does not hold them', async () => {
      const h = withHistory('atomic-outside');
      const res = await h.run([select, paint, clear('locked')]);
      expect(res.structuredContent!.error).toMatch(/Nothing was changed in the drawing, but these ran and stay.*color_set \(step 1\)/);
      expect(h.position()).toBe(0);
    });

    it('takes its steps back when it runs out of time', async () => {
      const h = withHistory('atomic-slow');
      let now = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      vi.mocked(h.adapter.clearLayer).mockImplementationOnce(async () => void (now = 30_000));
      const res = await h.run([paint, clear('ink'), paint]);
      clock.mockRestore();
      expect(res.structuredContent!.error).toMatch(/Out of time.*Nothing was changed/);
      expect(h.position()).toBe(0);
    });

    it('places shared geometry in every draw_strokes step', async () => {
      const h = withHistory('atomic-geometry');
      const at = (dx: number) => ({ tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [{ size: 3, geometryId: 'eye', dx }] } });
      const res = await h.run([at(0), at(5)], { geometry: [{ id: 'eye', points: [[1, 2], [3, 4]] }] });
      expect(res.isError).toBeFalsy();
      const operations = vi.mocked(h.adapter.paintTransaction).mock.calls[0][0].operations;
      expect(operations[1].params).toMatchObject({ strokes: [{ points: [{ x: 6, y: 2 }, { x: 8, y: 4 }] }] });
    });
  });

  it('takes back its own changes one at a time and then stops', async () => {
    const h = withHistory('undo-1');
    h.commit('artist-1');
    await h.draw();
    await h.draw();
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.position()).toBe(2);
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.position()).toBe(1);
    expect((await h.undo()).isError, 'the artist\'s stroke stays').toBe(true);
    expect(h.position()).toBe(1);
  });

  it('takes back a batch as a whole', async () => {
    const h = withHistory('undo-3');
    await h.draw();
    expect((await h.batch(5)).isError).toBeFalsy();
    expect(h.position()).toBe(6);
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.position()).toBe(1);
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.position()).toBe(0);
  });

  it.each([['below', Infinity], ['at', 8]])('takes back a call that added three entries, %s the history limit', async (_, limit) => {
    const h = withHistory(`undo-three-${limit}`, { limit, perCall: 3 });
    h.artist(10);
    await h.draw();
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.current()).toBe('artist-10');
  });

  it('takes back a batch and then the change before it, at the history limit', async () => {
    const h = withHistory('undo-full-batch', { limit: 10, perCall: 2 });
    h.artist(12);
    await h.draw();
    expect((await h.batch(3)).isError).toBeFalsy();
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.current()).toBe('agent-2');
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.current()).toBe('artist-12');
  });

  it('takes back a batch as a whole after more changes than it remembers', async () => {
    const h = withHistory('undo-long');
    for (let i = 0; i < 101; i++) await h.draw();
    expect((await h.batch(3)).isError).toBeFalsy();
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.current()).toBe('agent-101');
  });

  it('keeps what a failing call committed: the document is edited and agent_undo takes it back', async () => {
    const h = withHistory('undo-failed', { limit: 6, fail: true });
    h.artist(8);
    expect((await h.draw()).isError).toBe(true);
    expect(h.adapter.afterAgentEdit).toHaveBeenCalledWith('undo-failed', []);
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.current()).toBe('artist-8');
  });

  it('does not offer to undo a change that pushed the earlier state out of the history', async () => {
    const h = withHistory('undo-gone', { limit: 3, perCall: 3 });
    h.artist(2);
    expect((await h.draw()).isError).toBeFalsy();
    const res = await h.undo();
    expect(res.structuredContent?.error).toMatch(/no agent change/);
  });

  it('counts the first edit of an empty history as one step', async () => {
    const h = withHistory('undo-empty', { empty: true });
    await h.draw();
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.position()).toBe(0);
  });

  it('refuses once the artist has drawn on top', async () => {
    const h = withHistory('undo-2');
    await h.draw();
    h.commit('artist-1');
    expect((await h.undo()).isError).toBe(true);
    expect(h.position()).toBe(2);
  });

  /** The artist draws while the agent's call is still running. */
  function interrupted(docId: string, { fail = false, agentFirst = true } = {}) {
    let touched = 0;
    const h = withHistory(docId);
    const draw = h.adapter.drawStrokes;
    let armed = false;
    h.adapter.getArtistInputCount = () => touched;
    h.adapter.drawStrokes = async (...args) => {
      if (!armed) return draw(...args);
      armed = false;
      if (agentFirst && !fail) await draw(...args);
      touched++;
      h.commit('artist-stroke');
      if (fail) throw new Error('The layer changed while the strokes were drawn; nothing was applied');
      if (!agentFirst) await draw(...args);
      return { modified: true };
    };
    return { ...h, arm: () => void (armed = true) };
  }

  it.each([
    ['a failed call', { fail: true }],
    ["a successful call, under the agent's change", { agentFirst: false }],
    ["a successful call, over the agent's change", {}],
  ])('never takes back a stroke the artist made during %s', async (label, options) => {
    const h = interrupted(`undo-during-${label}`, options);
    await h.draw();
    h.arm();
    await h.draw();
    const before = h.position();
    expect((await h.undo()).isError).toBe(true);
    expect(h.position()).toBe(before);
  });

  it('never takes back a stroke the artist made during a batch', async () => {
    const h = interrupted('undo-during-batch', { agentFirst: false });
    let calls = 0;
    const draw = h.adapter.drawStrokes;
    h.adapter.drawStrokes = async (...args) => {
      if (++calls === 2) h.arm();
      return draw(...args);
    };
    await h.batch(3);
    // Only the step drawn on top of the artist's stroke may be taken back.
    expect((await h.undo()).isError).toBeFalsy();
    expect(h.current()).toBe('agent-2');
    expect((await h.undo()).isError).toBe(true);
    expect(h.current()).toBe('agent-2');
  });

  it('does not undo when the artist draws while agent_undo is getting ready', async () => {
    const h = withHistory('undo-racing');
    let touched = 0;
    h.adapter.getArtistInputCount = () => touched;
    await h.draw();
    const key = h.adapter.getHistoryKey;
    const revision = computeMcpRevision(h.adapter.getSnapshot()!, await key('undo-racing'));
    let reads = 0;
    h.adapter.getHistoryKey = async (doc) => {
      const value = await key(doc);
      if (++reads === 1) {
        touched++;
        h.commit('artist-stroke');
      }
      return value;
    };
    const res = await dispatchMcpTool({ ...ctx, docId: 'undo-racing' }, 'agent_undo', { expectedRevision: revision }, h.adapter);
    expect(res.isError).toBe(true);
    expect(h.current()).toBe('artist-stroke');
  });
});

describe('fill_area against vector line art', () => {
  it('takes a vector layer as the lines', async () => {
    const { adapter } = makeAdapter({}, { layers: [layer('ink'), layer('lines', { type: 'vector' })] });
    const res = await dispatchMcpTool(ctx, 'fill_area', {
      expectedRevision: await revisionOf(adapter), layerId: 'ink', boundaryLayerId: 'lines', x: 5, y: 5,
    }, adapter);
    expect(res.isError).toBeFalsy();
    expect(adapter.fillArea).toHaveBeenCalledWith('doc-1', expect.objectContaining({ boundaryLayerId: 'lines' }));
  });
});
