import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem, TextLayerData } from '../../types/editor';

const bridge = vi.hoisted(() => ({
  fromNativeLayerNodeMeta: (meta: object) => ({ ...meta }),
  ingestNativeDirtyRect: vi.fn(async (..._args: unknown[]) => ({})),
  mergeNativeFolder: vi.fn(async (..._args: unknown[]) => ({})),
  mergeNativeVisibleToNewLayer: vi.fn(),
  nativeEncloseFillDoc: vi.fn(async (..._args: unknown[]) => ({ modified: true })),
  nativeLiquifyBegin: vi.fn(async (..._args: unknown[]) => ['ink']),
  nativeLiquifyCancel: vi.fn(async () => {}),
  nativeLiquifyCommit: vi.fn(async (..._args: unknown[]) => ({ layerIds: ['ink'] })),
  nativeLiquifyStepGpu: vi.fn(async (..._args: unknown[]) => ({})),
  nativePaintUnfilledDoc: vi.fn(async (..._args: unknown[]) => ({ modified: false })),
  nativeTransformBegin: vi.fn(async (..._args: unknown[]) => ({ active: true })),
  nativeTransformCancel: vi.fn(async () => {}),
  nativeTransformCommit: vi.fn(async (..._args: unknown[]) => ({ modified: true })),
  nativeTransformUpdate: vi.fn(async (..._args: unknown[]) => ({})),
  readNativeLayerBoundsRgba: vi.fn(async () => ({ x: 0, y: 0, width: 10, height: 10, rgba: new Uint8ClampedArray(400) })),
  syncNativeLayers: vi.fn(async (..._args: unknown[]) => ({})),
  updateNativeLayer: vi.fn(async (..._args: unknown[]) => ({})),
}));
vi.mock('../../utils/nativeEngineBridge', () => bridge);
vi.mock('../../stores', () => ({
  useDocumentStore: { getState: () => ({ dimensions: { width: 100, height: 80, dpi: 254 }, colorMode: 'color' }) },
  useToolStore: {
    getState: () => ({
      primaryColor: '#111111',
      frameSettings: { thickness: 6, fillBackground: true, fillColor: '#eeeeee', gutterVerticalMm: 1, gutterHorizontalMm: 2 },
    }),
  },
}));
const text = vi.hoisted(() => ({
  textReplacements: vi.fn((layerId: string) => [{ layerId, x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array(4) }]),
}));
vi.mock('../../utils/vectorLayerRenderer', () => text);

import { createLayerShapesAdapter } from '../mcp/layerShapesAdapter';
import { fakeKit } from './layerKitFixture';

const ink = { id: 'ink', name: 'Ink', type: 'raster', parentId: null } as LayerItem;
const step = { from: { x: 0, y: 0 }, to: { x: 5, y: 0 }, pressure: 1, dwell: true };
const stroke = { mode: 'push' as const, size: 40, strength: 0.5, hardness: 0.5, steps: [step, step] };

describe('layer shapes adapter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('commits a liquify session, and cancels it when a step fails', async () => {
    const { kit } = fakeKit([ink]);
    const adapter = createLayerShapesAdapter(kit);
    expect(await adapter.liquify('doc-1', ['ink'], [stroke])).toEqual({ modified: true });
    expect(bridge.nativeLiquifyBegin).toHaveBeenCalledWith(false, ['ink']);
    expect(bridge.nativeLiquifyStepGpu).toHaveBeenCalledTimes(2);
    expect(bridge.nativeLiquifyCommit).toHaveBeenCalledWith('doc-1');
    expect(bridge.nativeLiquifyCancel).not.toHaveBeenCalled();
    bridge.nativeLiquifyStepGpu.mockRejectedValueOnce(new Error('gpu'));
    await expect(adapter.liquify('doc-1', ['ink', 'b'], [stroke])).rejects.toThrow('gpu');
    expect(bridge.nativeLiquifyCancel).toHaveBeenCalledTimes(1);
  });

  it('warps through a transform session and cancels it on failure', async () => {
    const { kit } = fakeKit([ink]);
    const adapter = createLayerShapesAdapter(kit);
    const warp = { mode: 'puppet' as const, pins: [{ from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }] };
    await adapter.warp('doc-1', ['ink'], warp);
    expect(bridge.nativeTransformBegin).toHaveBeenCalledWith('puppet', ['ink'], true);
    expect(bridge.nativeTransformUpdate).toHaveBeenCalledWith({
      mode: 'puppet', puppetPins: [{ id: 'pin-0', restX: 1, restY: 2, x: 3, y: 4, rotation: 0, depth: 0 }],
    });
    expect(bridge.nativeTransformCommit).toHaveBeenCalledWith('doc-1');
    bridge.nativeTransformCommit.mockRejectedValueOnce(new Error('lost'));
    await expect(adapter.warp('doc-1', ['ink'], warp)).rejects.toThrow('lost');
    expect(bridge.nativeTransformCancel).toHaveBeenCalledTimes(1);
  });

  it('renames a text layer with its words only while it is still called after them', async () => {
    const textData = { text: 'Old', x: 1, y: 1, fontSize: 20, color: '#000000' } as TextLayerData;
    const { kit } = fakeKit([{ ...ink, name: 'C01 notes', type: 'text', textData }]);
    await createLayerShapesAdapter(kit).updateText('doc-1', 'ink', { text: 'New words' });
    const [, layers] = bridge.syncNativeLayers.mock.calls[0] as unknown as [string, LayerItem[]];
    expect(layers[0].name).toBe('C01 notes');
  });

  it('merges a folder and drops its layers from the panel', async () => {
    const { kit, layersRef } = fakeKit([
      { ...ink, id: 'f', type: 'folder' }, { ...ink, id: 'a', parentId: 'f' }, ink,
    ]);
    const { layerId } = await createLayerShapesAdapter(kit).mergeFolder('doc-1', 'f');
    expect(bridge.mergeNativeFolder).toHaveBeenCalledWith('doc-1', 'f', layerId);
    expect(layersRef.current.map((l) => l.id)).toEqual([layerId, 'ink']);
  });

  it('reports that nothing visible could be copied', async () => {
    const { kit } = fakeKit([ink]);
    bridge.mergeNativeVisibleToNewLayer.mockResolvedValueOnce(null);
    expect(await createLayerShapesAdapter(kit).mergeVisible('doc-1', 'Merged')).toBeNull();
  });

  it('makes the frame folder and its layer in one step, with the frame tool settings', async () => {
    const { kit, layersRef } = fakeKit([ink]);
    const polygon = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 40 }];
    const made = await createLayerShapesAdapter(kit).addPanels('doc-1', {
      name: null, aboveLayerId: null, panels: [polygon], style: { fillColor: '#ff0000' },
    });
    expect(layersRef.current.map((l) => l.id)).toEqual([made.folderId, made.layerId, 'ink']);
    expect(layersRef.current[0]).toMatchObject({
      type: 'frame-folder',
      comicFrames: [{ polygon, borderWidth: 6, gutterVertical: 10, gutterHorizontal: 20, fillColor: '#ff0000', strokeColor: '#111111' }],
    });
    expect(layersRef.current[1]).toMatchObject({ type: 'raster', parentId: made.folderId });
    expect(bridge.syncNativeLayers).toHaveBeenCalledTimes(1);
    expect(bridge.syncNativeLayers).toHaveBeenCalledWith('doc-1', layersRef.current, made.layerId, {
      recordHistory: true, historyLabel: 'Create Frame Folder',
    });
  });

  it('chooses the enclose or the unfilled brush command', async () => {
    const { kit } = fakeKit([ink]);
    const adapter = createLayerShapesAdapter(kit);
    const request = {
      layerId: 'ink', points: [[0, 0], [1, 0], [1, 1]] as Array<[number, number]>, brushRadius: null, gapsOnly: true,
      color: '#000000', opacity: 1, tolerance: 32, closeGap: 4, expand: 2, referAllLayers: false, hiddenLayerIds: [],
    };
    await adapter.encloseFill('doc-1', request);
    expect(kit.activate).not.toHaveBeenCalled();
    expect(bridge.nativeEncloseFillDoc).toHaveBeenCalledWith(
      expect.objectContaining({ encloseTarget: 'unfilled-only', referMode: 'refer-active', areaScale: 2 }), 'doc-1'
    );
    expect(await adapter.encloseFill('doc-1', { ...request, brushRadius: 8 })).toEqual({ modified: false });
    expect(bridge.nativePaintUnfilledDoc).toHaveBeenCalledWith(expect.objectContaining({ brushRadius: 8 }), 'doc-1');
  });
});

describe('layer shapes adapter, one step per edit', () => {
  beforeEach(() => vi.clearAllMocks());

  it('writes new words and pixels as one recorded edit', async () => {
    const textData = { text: 'Old', x: 1, y: 1, fontSize: 20, color: '#000000' } as TextLayerData;
    const { kit, layersRef } = fakeKit([{ ...ink, name: 'Old', type: 'text', textData }]);
    await createLayerShapesAdapter(kit).updateText('doc-1', 'ink', { text: 'New words' });
    expect(bridge.updateNativeLayer).not.toHaveBeenCalled();
    expect(bridge.ingestNativeDirtyRect).not.toHaveBeenCalled();
    expect(bridge.syncNativeLayers).toHaveBeenCalledTimes(1);
    const [, layers, , options] = bridge.syncNativeLayers.mock.calls[0] as unknown as [string, LayerItem[], string, any];
    expect(layers[0]).toMatchObject({ name: 'New words', textData: { text: 'New words' } });
    expect(options).toMatchObject({ recordHistory: true, replacements: [{ layerId: 'ink' }] });
    expect(layersRef.current[0].textData?.text).toBe('New words');
  });

  it('keeps the lines of drawings that are not shown out of an enclose fill', async () => {
    const { kit } = fakeKit([ink]);
    await createLayerShapesAdapter(kit).encloseFill('doc-1', {
      layerId: 'ink', points: [[0, 0], [1, 0], [1, 1]], brushRadius: null, gapsOnly: false, color: '#000000',
      opacity: 1, tolerance: 32, closeGap: 4, expand: 0, referAllLayers: true, hiddenLayerIds: ['cel-2'],
    });
    expect(bridge.nativeEncloseFillDoc.mock.calls[0][0]).toMatchObject({ hiddenLayerIds: ['cel-2'] });
  });
});
