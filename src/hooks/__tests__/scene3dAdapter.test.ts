import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import type { LayerItem } from '../../types/editor';

const native = vi.hoisted(() => ({
  ingestNativeDirtyRect: vi.fn(async (): Promise<object | null> => ({})),
  syncNativeLayers: vi.fn(async (..._args: unknown[]): Promise<object | null> => ({})),
}));
vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/nativeEngineBridge')>()),
  ...native,
}));

import { toolStoreActions, useDocumentStore, useToolStore, useUiStore, workspaceStoreActions } from '../../stores';
import { scene3DBridge, store3DActions, use3DStore } from '../../stores/use3DStore';
import { studio3DBridge, studio3DStoreActions, useStudio3DStore } from '../../stores/useStudio3DStore';
import { createAdapterKit, type McpEditorBridgeProps } from '../mcp/adapterKit';
import { createScene3DAdapter } from '../mcp/scene3dAdapter';

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null, ...extra }) as LayerItem;

const canvas = (width: number, height: number) =>
  ({
    width,
    height,
    getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4) }) }),
  }) as unknown as HTMLCanvasElement;

function setup() {
  const layersRef = { current: [layer('ink'), layer('paper')] } as MutableRefObject<LayerItem[]>;
  const props = {
    layersRef,
    layersSessionId: 'doc-1',
    activeLayerId: 'ink',
    setLayers: vi.fn(),
    setActiveLayerId: vi.fn(),
    jumpToHistoryIndex: vi.fn(async () => {}),
  } as unknown as McpEditorBridgeProps;
  const adapter = createScene3DAdapter(createAdapterKit({ current: props }));
  return { adapter, props, layersRef };
}

/** What `Local3DContainer` registers once its renderer is up. */
function mountView() {
  const view = {
    readScene: vi.fn(() => ({ camera: { position: [0, 1, 3], target: [0, 1, 0], fov: 45 }, model: null, pose: null }) as never),
    createMannequin: vi.fn(() => store3DActions.setLoadedModel('Mannequin', 'primitive', true)),
    createPrimitive: vi.fn((type) => store3DActions.setLoadedModel(type, 'primitive', false, type)),
    applyScene: vi.fn(),
    captureView: vi.fn(() => new Uint8ClampedArray(16)),
    bakeLayers: vi.fn(),
  };
  Object.assign(scene3DBridge, view);
  return view;
}

const line = () => ({
  layers: [layer('folder-1', { type: 'folder' }), layer('line-1', { parentId: 'folder-1', thumbnailUrl: 'data:x' })],
  canvases: [canvas(1, 1), canvas(2, 2)],
});

describe('3D MCP adapter', () => {
  beforeEach(() => {
    useDocumentStore.setState({
      activeDocumentId: 'doc-1',
      documents: [{ id: 'doc-1', name: 'Doc' } as never],
      dimensions: { width: 640, height: 480 } as never,
    });
    toolStoreActions.selectTool('brush');
    vi.clearAllMocks();
  });
  afterEach(() => {
    for (const key of Object.keys(scene3DBridge)) delete scene3DBridge[key as keyof typeof scene3DBridge];
    studio3DBridge.capture = undefined;
    studio3DBridge.isReady = undefined;
    toolStoreActions.close3DLayer();
    useDocumentStore.setState({ activeDocumentId: null, documents: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('opens like the menu, loads the mannequin, and gives the brush back on close', async () => {
    const view = mountView();
    const { adapter } = setup();
    await adapter.open('doc-1');
    expect(useUiStore.getState().is3DLayerOpen).toBe(true);
    expect(useToolStore.getState().tool).toBe('3d');
    expect(view.createMannequin).toHaveBeenCalledTimes(1);

    await adapter.open('doc-1', 'mannequin');
    expect(view.createMannequin).toHaveBeenCalledTimes(1);
    await adapter.open('doc-1', 'cube');
    expect(view.createPrimitive).toHaveBeenCalledWith('cube');
    expect(adapter.state().model).toMatchObject({ primitive: 'cube', mannequin: false });

    adapter.close('doc-1');
    expect(useUiStore.getState().is3DLayerOpen).toBe(false);
    expect(useToolStore.getState().tool).toBe('brush');
    expect(use3DStore.getState().modelKind).toBe('none');
  });

  it('closes again when the view never starts', async () => {
    vi.useFakeTimers();
    const { adapter } = setup();
    const failed = expect(adapter.open('doc-1')).rejects.toThrow(/did not start/);
    await vi.runAllTimersAsync();
    await failed;
    expect(useUiStore.getState().is3DLayerOpen).toBe(false);
    expect(useToolStore.getState().tool).toBe('brush');
  });

  it('refuses a change while the artist is rendering, or with the view closed', async () => {
    const { adapter } = setup();
    await expect(adapter.apply('doc-1', { matchPerspectiveRuler: true })).rejects.toThrow(/closed/);
    const view = mountView();
    store3DActions.setIsBaking(true);
    await expect(adapter.apply('doc-1', {})).rejects.toThrow(/rendering/);
    store3DActions.setIsBaking(false);
    await adapter.apply('doc-1', { matchPerspectiveRuler: true });
    expect(view.applyScene).toHaveBeenCalledWith({ matchPerspectiveRuler: true });
  });

  it('adds line art above the given layer, then closes the view', async () => {
    const view = mountView();
    const baked = line();
    view.bakeLayers.mockResolvedValue(baked);
    const { adapter, props, layersRef } = setup();
    await adapter.open('doc-1');

    const res = await adapter.toLayers('doc-1', { mode: 'raster' }, { aboveLayerId: 'paper', keepOpen: false });

    expect(res.layerIds).toEqual(['folder-1', 'line-1']);
    expect(layersRef.current.map((l) => l.id)).toEqual(['ink', 'folder-1', 'line-1', 'paper']);
    expect(props.setActiveLayerId).toHaveBeenCalledWith('folder-1');
    expect(baked.canvases.map((c) => c.width)).toEqual([0, 0]);
    expect(useUiStore.getState().is3DLayerOpen).toBe(false);
  });

  it('changes nothing and releases the canvases when the layers cannot be saved', async () => {
    const view = mountView();
    const baked = line();
    view.bakeLayers.mockResolvedValue(baked);
    native.syncNativeLayers.mockResolvedValueOnce(null);
    const { adapter, layersRef } = setup();
    await adapter.open('doc-1');

    await expect(adapter.toLayers('doc-1', { mode: 'raster' }, { aboveLayerId: null, keepOpen: false })).rejects.toThrow(
      /could not be added/
    );

    expect(layersRef.current.map((l) => l.id)).toEqual(['ink', 'paper']);
    expect(baked.canvases.map((c) => c.width)).toEqual([0, 0]);
    expect(useUiStore.getState().is3DLayerOpen).toBe(true);
  });

  it('changes the studio as one undo step', async () => {
    const { adapter } = setup();
    const before = useStudio3DStore.getState();
    const past = () => {
      let steps = 0;
      while (studio3DStoreActions.undo()) steps++;
      while (studio3DStoreActions.redo());
      return steps;
    };
    const stepsBefore = past();
    const id = before.selectedItemId!;

    await adapter.studioApply('doc-1', {
      lightingPreset: 'high-key',
      item: { rotation: [0, 30, 0] },
      material: { preset: 'clay', patch: { celEnabled: true } },
      camera: { yaw: 90, pitch: 0, distance: 3, target: [0, 0, 0] },
    });

    const after = useStudio3DStore.getState();
    expect(after.lighting.activePresetId).toBe('high-key');
    expect(after.items.find((i) => i.id === id)!.transform.rotation).toEqual([0, 30, 0]);
    expect(after.material).toMatchObject({ preset: 'clay', celEnabled: true });
    expect(after.camera.position[0]).toBeCloseTo(3);
    expect(past()).toBe(stepsBefore + 1);
    studio3DStoreActions.undo();
    expect(useStudio3DStore.getState().lighting.activePresetId).toBe(before.lighting.activePresetId);
    expect(useStudio3DStore.getState().material.preset).toBe(before.material.preset);
  });

  it('waits for a slider the artist is dragging, whose own undo step survives', async () => {
    const { adapter } = setup();
    const before = useStudio3DStore.getState().lighting.grading.ambientIntensity;
    studio3DStoreActions.beginHistoryBatch();
    studio3DStoreActions.updateGrading({ ambientIntensity: before + 0.2 });

    await expect(adapter.studioApply('doc-1', { ambient: 1.4 })).rejects.toThrow(/Nothing was changed/);

    studio3DStoreActions.endHistoryBatch();
    studio3DStoreActions.undo();
    expect(useStudio3DStore.getState().lighting.grading.ambientIntensity).toBe(before);
  });

  it('opens the studio panel when asked, and needs it to capture', async () => {
    const { adapter } = setup();
    await expect(adapter.studioCapture('doc-1', 256)).rejects.toThrow(/openPanel/);
    const open = vi.spyOn(workspaceStoreActions, 'focusOrOpenPanel').mockImplementation(() => {
      studio3DBridge.capture = () => null;
    });
    await adapter.studioApply('doc-1', { openPanel: true });
    expect(open).toHaveBeenCalledWith('studio-3d');
    expect(adapter.studioState().panelOpen).toBe(true);
  });

  it('inserts the studio render as a layer of the document size', async () => {
    // There is no DOM here: give the layer builder canvases that only record sizes.
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        toDataURL: () => 'data:image/png;base64,',
        getContext() {
          const { width, height } = this as { width: number; height: number };
          return { drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4) }) };
        },
      }),
    });
    const capture = vi.fn(() => canvas(640, 512));
    studio3DBridge.capture = capture;
    studio3DBridge.isReady = () => true;
    const { adapter } = setup();

    const res = await adapter.studioToLayers('doc-1', null);

    expect(capture).toHaveBeenCalledWith({ width: 640, height: 512, transparentBackground: true });
    expect(res.layerIds[0]).toMatch(/^layer-3dstudio-/);
    const options = native.syncNativeLayers.mock.calls[0][3] as { replacements: object[] };
    expect(options.replacements).toEqual([expect.objectContaining({ layerId: res.layerIds[0], width: 640, height: 480 })]);
  });
});

describe('3D layers survive Undo and Redo', () => {
  beforeEach(() => useDocumentStore.setState({ activeDocumentId: 'doc-1', documents: [{ id: 'doc-1' } as never] }));
  afterEach(() => useDocumentStore.setState({ activeDocumentId: null, documents: [] }));

  it('writes the layers and their pixels in one recorded step', async () => {
    const view = mountView();
    view.bakeLayers.mockResolvedValue(line());
    const sync = vi.fn(async (..._args: unknown[]) => ({}));
    native.syncNativeLayers.mockImplementation(sync);
    const { adapter } = setup();
    await adapter.toLayers('doc-1', { mode: 'raster' }, { aboveLayerId: 'paper', keepOpen: true });
    expect(sync).toHaveBeenCalledTimes(1);
    const [, layers, , options] = sync.mock.calls[0] as unknown as [string, LayerItem[], string, any];
    expect(layers.map((l) => l.id)).toEqual(['ink', 'folder-1', 'line-1', 'paper']);
    expect(options.recordHistory).toBe(true);
    expect(options.replacements.map((r: { layerId: string; width: number }) => [r.layerId, r.width])).toEqual([['line-1', 2]]);
    expect(native.ingestNativeDirtyRect).not.toHaveBeenCalled();
  });

  it('leaves a locked perspective ruler where the artist put it', async () => {
    mountView();
    const { adapter } = setup();
    useDocumentStore.setState({ perspectiveRuler: { locked: true } as never });
    await expect(adapter.apply('doc-1', { matchPerspectiveRuler: true })).rejects.toThrow(/locked/);
    useDocumentStore.setState({ perspectiveRuler: null });
  });
});
