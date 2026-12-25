import { describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import type { PerspectiveRuler } from '../../../types/perspective';
import type { SymmetryRulerState } from '../../../utils/symmetryRuler';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { CanvasSetupAdapter } from '../tools/canvasSetup';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null, ...extra }) as LayerItem;

function setup(layers = [layer('ink'), layer('layer-bg', { locked: true, backgroundColor: '#ffffff' })]) {
  let history = 1;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 800, height: 600, colorMode: 'color', layers, activeLayerId: 'ink', timeline: null,
  };
  let perspective: PerspectiveRuler | null = null;
  let symmetry: SymmetryRulerState = {
    enabled: false, visible: true, mode: 'vertical', centerX: 0.5, centerY: 0.5, angleDeg: 0, radialCount: 6, locked: false,
  };
  const canvas = {
    resize: vi.fn(async () => void history++),
    setPaper: vi.fn(async () => void history++),
    getTexture: vi.fn(() => null),
    setTexture: vi.fn(async () => void history++),
    setGrid: vi.fn((patch) => ({ enabled: false, size: 64, subdivisions: 4, opacity: 0.55, ...patch })),
    getPerspective: () => perspective,
    setPerspective: vi.fn(async (_docId: string, next: PerspectiveRuler | null) => {
      perspective = next;
      history++;
    }),
    getSymmetry: () => symmetry,
    setSymmetry: vi.fn((patch: Partial<SymmetryRulerState>) => (symmetry = { ...symmetry, ...patch })),
  } satisfies CanvasSetupAdapter;
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_docId: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => null,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    isLayerEffectivelyVisible: () => true,
    afterAgentEdit: vi.fn(),
    undoTo: vi.fn(async (_docId: string, target: number) => {
      history = target;
    }),
    drawStrokes: vi.fn(async () => {
      history++;
      return { modified: true };
    }),
    groups: { canvasSetup: canvas },
  } as unknown as McpEditorAdapter;
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const call = async (name: string, args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, name, { expectedRevision: await revision(), ...args }, adapter);
  return { adapter, canvas, call, position: () => history };
}

const data = (res: { structuredContent?: unknown }) => res.structuredContent as Record<string, any>;

describe('canvas_resize', () => {
  it('keeps the artwork at the anchor, scales it, or crops to a rectangle', async () => {
    const { call, canvas } = setup();
    const grown = await call('canvas_resize', { width: 1000, height: 600, anchor: 'right' });
    expect(canvas.resize).toHaveBeenLastCalledWith('doc-1', {
      width: 1000, height: 600, scaleContent: false, offsetX: 200, offsetY: 0, backgroundColor: '#ffffff',
    });
    expect(data(grown).movedBy).toEqual({ x: 200, y: 0 });
    await call('canvas_resize', { width: 400, height: 300, scaleArtwork: true });
    expect(canvas.resize).toHaveBeenLastCalledWith('doc-1', {
      width: 400, height: 300, scaleContent: true, backgroundColor: '#ffffff',
    });
    await call('canvas_resize', { crop: { x: 10, y: 20, width: 100, height: 50 } });
    expect(canvas.resize).toHaveBeenLastCalledWith('doc-1', {
      width: 100, height: 50, scaleContent: false, offsetX: -10, offsetY: -20, backgroundColor: '#ffffff',
    });
  });

  it('is undone by agent_undo', async () => {
    const { call, position } = setup();
    await call('canvas_resize', { width: 900, height: 600 });
    await call('agent_undo', {});
    expect(position()).toBe(1);
  });

  it('refuses mixed or missing arguments, locked layers and crops off the canvas', async () => {
    const { call, canvas } = setup();
    const error = async (args: Record<string, unknown>) => data(await call('canvas_resize', args)).error;
    expect(await error({ crop: { x: 0, y: 0, width: 10, height: 10 }, anchor: 'left' })).toMatch(/Leave out anchor/);
    expect(await error({ crop: { x: 700, y: 0, width: 200, height: 10 } })).toMatch(/inside the 800x600/);
    expect(await error({ width: 100 })).toMatch(/width and height, or crop/);
    expect(await error({ width: 100, height: 100, scaleArtwork: true, anchor: 'top' })).toMatch(/anchor does not apply/);
    expect((await call('canvas_resize', { width: 800, height: 600 })).isError).toBeFalsy();
    const locked = setup([layer('ink', { locked: true })]);
    expect(data(await locked.call('canvas_resize', { width: 10, height: 10 })).error).toMatch(/"ink" is locked/);
    expect(canvas.resize).not.toHaveBeenCalled();
    expect(locked.canvas.resize).not.toHaveBeenCalled();
  });
});

describe('canvas_setup', () => {
  it('sets paper and texture as two steps that one agent_undo takes back, and the grid', async () => {
    const { call, canvas, position } = setup();
    const res = await call('canvas_setup', { paper: '#FCF8F2', texture: { kind: 'sketch-tooth' }, grid: { size: 32 } });
    expect(res.isError).toBeFalsy();
    expect(canvas.setPaper).toHaveBeenCalledWith('doc-1', 'layer-bg', '#fcf8f2');
    expect(canvas.setTexture).toHaveBeenCalledWith('doc-1', { textureId: 'sketch-tooth', strength: 0.45, scale: 1 });
    expect(canvas.setGrid).toHaveBeenCalledWith({ size: 32, enabled: true });
    expect(position()).toBe(3);
    await call('agent_undo', {});
    expect(position()).toBe(1);
  });

  it('records nothing for the grid alone or for what is already set', async () => {
    const { call, canvas, position, adapter } = setup();
    await call('canvas_setup', { grid: { show: false } });
    await call('canvas_setup', { paper: '#ffffff', texture: { kind: 'none' } });
    expect(canvas.setGrid).toHaveBeenCalledWith({ enabled: false });
    expect(canvas.setPaper).not.toHaveBeenCalled();
    expect(canvas.setTexture).not.toHaveBeenCalled();
    expect(position()).toBe(1);
    expect(adapter.afterAgentEdit).not.toHaveBeenCalled();
  });

  it('refuses nothing to do, a missing paper layer and values for no texture', async () => {
    const { call } = setup();
    expect(data(await call('canvas_setup', {})).error).toMatch(/paper, texture or grid/);
    expect(data(await call('canvas_setup', { texture: { kind: 'none', scale: 2 } })).error).toMatch(/no strength or scale/);
    expect(data(await setup([layer('ink')]).call('canvas_setup', { paper: '#000000' })).error).toMatch(/no Background/);
    expect(data(await call('canvas_setup', { paper: 'blue' })).error).toMatch(/format/);
  });
});

describe('ruler_set', () => {
  it('sets a perspective ruler, returns what to draw towards, and undoes it', async () => {
    const { call, canvas, position } = setup();
    const res = await call('ruler_set', { perspective: { type: '2-point', points: [{ x: -400, y: 300 }, { x: 1200, y: 300 }] } });
    expect(data(res).perspective).toMatchObject({
      type: '2-point', points: [{ x: -400, y: 300 }, { x: 1200, y: 300 }], horizon: { x: -400, y: 300, angle: 0 }, snap: true,
    });
    expect(position()).toBe(2);
    await call('ruler_set', { perspective: { type: 'off' } });
    expect(canvas.setPerspective).toHaveBeenLastCalledWith('doc-1', null);
    await call('agent_undo', {});
    expect(position()).toBe(2);
  });

  it('turns on symmetry without an undo step, and reads the rulers when given nothing', async () => {
    const { call, canvas, position } = setup();
    const res = await call('ruler_set', { symmetry: { mode: 'radial', center: { x: 200, y: 150 }, sectors: 8 } });
    expect(canvas.setSymmetry).toHaveBeenCalledWith({
      enabled: true, visible: true, mode: 'radial', centerX: 0.25, centerY: 0.25, radialCount: 8,
    });
    expect(data(res).symmetry).toEqual({ mode: 'radial', center: { x: 200, y: 150 }, angle: 0, sectors: 8 });
    const read = await call('ruler_set', {});
    expect(data(read)).toMatchObject({ perspective: null, symmetry: { mode: 'radial' } });
    await call('ruler_set', { symmetry: { mode: 'off' } });
    expect(canvas.setSymmetry).toHaveBeenLastCalledWith({ enabled: false });
    expect(position()).toBe(1);
  });

  it('refuses values the ruler cannot take, before changing either', async () => {
    const { call, canvas } = setup();
    const error = async (args: Record<string, unknown>) => data(await call('ruler_set', args)).error;
    expect(await error({ perspective: { type: '2-point', points: [{ x: 1, y: 1 }] } })).toMatch(/exactly 2/);
    expect(await error({ perspective: { type: '3-point', horizonAngle: 5 } })).toMatch(/1-point/);
    expect(await error({ perspective: { type: 'off', snap: false } })).toMatch(/takes nothing else/);
    expect(await error({ perspective: { type: '1-point' }, symmetry: { mode: 'vertical', sectors: 3 } })).toMatch(/sectors/);
    expect(await error({ symmetry: { mode: 'vertical', center: { x: 900, y: 0 } } })).toMatch(/on the 800x600/);
    expect(await error({ symmetry: { mode: 'off', angle: 1 } })).toMatch(/takes nothing else/);
    expect(canvas.setPerspective).not.toHaveBeenCalled();
    expect(canvas.setSymmetry).not.toHaveBeenCalled();
  });
});

describe('draw_strokes mirror', () => {
  const stroke = { size: 4, points: [{ x: 10, y: 20, pressure: 0.5 }] };

  it('adds the reflected strokes to the same call', async () => {
    const { call, adapter, position } = setup();
    await call('draw_strokes', { layerId: 'ink', strokes: [stroke], mirror: { axis: 'vertical', at: 100 } });
    const strokes = vi.mocked(adapter.drawStrokes).mock.calls[0][2];
    expect(strokes.map((s) => s.points[0])).toEqual([{ x: 10, y: 20, pressure: 0.5 }, { x: 190, y: 20, pressure: 0.5 }]);
    expect(position()).toBe(2);
    await call('draw_strokes', { layerId: 'ink', strokes: [stroke], mirror: { axis: 'horizontal', at: 30 } });
    expect(vi.mocked(adapter.drawStrokes).mock.calls[1][2][1].points[0]).toMatchObject({ x: 10, y: 40 });
  });

  it('counts the reflections against the limits', async () => {
    const { call, adapter } = setup();
    const mirror = { axis: 'vertical', at: 0 };
    const many = await call('draw_strokes', { layerId: 'ink', strokes: Array(33).fill(stroke), mirror });
    expect(data(many).error).toMatch(/at most 32 strokes/);
    const long = { size: 4, points: Array(2049).fill({ x: 1, y: 1 }) };
    expect(data(await call('draw_strokes', { layerId: 'ink', strokes: [long], mirror })).error).toMatch(/4098/);
    expect(adapter.drawStrokes).not.toHaveBeenCalled();
  });
});

describe('a locked ruler', () => {
  it('stays where the artist put it', async () => {
    const { call, canvas } = setup();
    canvas.getPerspective = () => ({ type: '1-point', locked: true, vps: [] }) as unknown as PerspectiveRuler;
    for (const perspective of [{ type: 'off' }, { type: '2-point' }]) {
      expect(data(await call('ruler_set', { perspective })).error).toMatch(/locked/);
    }
    expect(canvas.setPerspective).not.toHaveBeenCalled();
  });

  it('includes the symmetry ruler', async () => {
    const { call, canvas } = setup();
    const symmetry = canvas.getSymmetry();
    canvas.getSymmetry = () => ({ ...symmetry, locked: true });
    expect(data(await call('ruler_set', { symmetry: { mode: 'off' } })).error).toMatch(/locked/);
    expect(canvas.setSymmetry).not.toHaveBeenCalled();
  });
});

describe('a failed batch', () => {
  it('names the symmetry ruler it leaves on, which also mirrors the artist\'s strokes', async () => {
    const { call, canvas } = setup();
    const res = await call('batch_edit', {
      steps: [
        { tool: 'ruler_set', arguments: { symmetry: { mode: 'vertical' } } },
        { tool: 'layer_clear', arguments: { layerId: 'layer-bg' } },
      ],
    });
    expect(canvas.getSymmetry().enabled).toBe(true);
    expect(data(res).error).toMatch(/these ran and stay.*ruler_set \(step 1\)/);
  });
});
