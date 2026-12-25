import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';

const bridge = vi.hoisted(() => ({
  addNativeLayer: vi.fn(async (..._args: unknown[]) => ({})),
  addNativeLayerMask: vi.fn(async (..._args: unknown[]) => ({})),
  ingestNativeDirtyRect: vi.fn(async (_params: { x: number; y: number; width: number; height: number; bytes: Uint8Array }) => ({})),
  nativeGetHistory: vi.fn(async () => ({ index: 3, entries: [0, 1, 2, 3].map((i) => ({ id: `e${i}` })) })),
  getHistorySnapshotEntries: (snap: { entries: Array<{ id: string }> } | null) => snap?.entries ?? [],
  nativeSelectionFillColor: vi.fn(async (..._args: unknown[]) => ({ modified: true })),
  readNativeLayerBoundsRgba: vi.fn(),
  readNativeLayerMaskRgba: vi.fn(),
  removeNativeLayerMask: vi.fn(async (..._args: unknown[]) => ({})),
  syncNativeLayers: vi.fn(async (..._args: unknown[]) => ({})),
  updateNativeLayer: vi.fn(async (..._args: unknown[]) => ({})),
}));
vi.mock('../../utils/nativeEngineBridge', () => bridge);
vi.mock('../../stores', () => ({
  useDocumentStore: { getState: () => ({ dimensions: { width: 4, height: 2 }, colorMode: 'color' }) },
}));

import { createLayerEffectsAdapter } from '../mcp/layerEffectsAdapter';
import { fakeKit } from './layerKitFixture';

const ink = { id: 'ink', name: 'Ink', type: 'raster', parentId: null } as LayerItem;
const rectangle = { shape: 'rectangle' as const, x: 0, y: 0, width: 2, height: 2, expand: 0, feather: 0, invert: false };

describe('layer effects adapter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records a property change as one history step', async () => {
    const { kit, layersRef } = fakeKit([ink]);
    await createLayerEffectsAdapter(kit).patchLayer('doc-1', 'ink', { toneEnabled: true }, 'Screentone');
    expect(bridge.updateNativeLayer).toHaveBeenCalledWith('doc-1', 'ink', {
      toneEnabled: true, recordHistory: true, historyLabel: 'Screentone',
    });
    expect(layersRef.current[0].toneEnabled).toBe(true);
  });

  it('adds an adjustment layer above the given one, in one step', async () => {
    const { kit, layersRef, setActiveLayerId } = fakeKit([{ ...ink, id: 'top' }, { ...ink, parentId: 'f' }]);
    const { layerId } = await createLayerEffectsAdapter(kit).addAdjustmentLayer('doc-1', {
      data: { type: 'levels', blackPoint: 0, gamma: 2, whitePoint: 255 }, name: null, clipped: true, aboveLayerId: 'ink',
    });
    const made = expect.objectContaining({ id: layerId, name: 'Levels 1', type: 'adjustment', parentId: 'f', clipped: true });
    expect(bridge.addNativeLayer).toHaveBeenCalledWith('doc-1', made, 1, true);
    expect(layersRef.current.map((l) => l.id)).toEqual(['top', layerId, 'ink']);
    expect(setActiveLayerId).toHaveBeenCalledWith(layerId);
  });

  it('takes the tone layer back when its area cannot be filled', async () => {
    const { kit, jumpToHistoryIndex } = fakeKit([ink]);
    bridge.nativeSelectionFillColor.mockResolvedValueOnce(null as never);
    await expect(
      createLayerEffectsAdapter(kit).addToneLayer('doc-1', { name: 'T', aboveLayerId: null, tone: {}, region: rectangle })
    ).rejects.toThrow(/could not be filled/);
    // Guarded: it jumps only while this document's newest step is still the tone layer.
    expect(jumpToHistoryIndex).toHaveBeenCalledWith(2, { docId: 'doc-1', entryId: 'e3', index: 3 });
  });

  it('says the empty tone layer stays when it can no longer be taken back safely', async () => {
    const { kit, jumpToHistoryIndex } = fakeKit([ink]);
    bridge.nativeSelectionFillColor.mockResolvedValueOnce(null as never);
    jumpToHistoryIndex.mockRejectedValueOnce(new Error('History changed before agent undo; nothing undone'));
    await expect(
      createLayerEffectsAdapter(kit).addToneLayer('doc-1', { name: 'T', aboveLayerId: null, tone: {}, region: rectangle })
    ).rejects.toThrow(/could not be filled.*empty tone layer.*stays/);
  });

  it('adds a mask and paints it so only the region shows', async () => {
    const { kit, layersRef } = fakeKit([ink]);
    await createLayerEffectsAdapter(kit).addMask('doc-1', 'ink', rectangle);
    expect(bridge.addNativeLayerMask).toHaveBeenCalledWith('doc-1', 'ink', 255, true);
    const write = bridge.ingestNativeDirtyRect.mock.calls[0][0];
    expect(write).toMatchObject({ width: 4, height: 2, isMask: true, recordHistory: true });
    expect([...write.bytes]).toEqual([255, 255, 0, 0, 255, 255, 0, 0]);
    expect(layersRef.current[0].hasMask).toBe(true);
  });

  it('adds no mask for layer_pixels of an empty layer', async () => {
    const { kit } = fakeKit([ink]);
    bridge.readNativeLayerBoundsRgba.mockResolvedValueOnce(null);
    const region = { shape: 'layer_pixels' as const, expand: 0, feather: 0, invert: false };
    await expect(createLayerEffectsAdapter(kit).addMask('doc-1', 'ink', region)).rejects.toThrow(/Nothing is painted/);
    expect(bridge.addNativeLayerMask).not.toHaveBeenCalled();
  });

  it('writes only the part of the mask that changes', async () => {
    const { kit } = fakeKit([ink]);
    const rgba = new Uint8ClampedArray(4 * 2 * 4).fill(255);
    rgba[0] = 0;
    bridge.readNativeLayerMaskRgba.mockResolvedValue({ width: 4, height: 2, rgba });
    const adapter = createLayerEffectsAdapter(kit);
    expect(await adapter.paintMask('doc-1', 'ink', rectangle, false)).toEqual({ modified: true });
    const write = bridge.ingestNativeDirtyRect.mock.calls[0][0];
    expect(write).toMatchObject({ x: 0, y: 0, width: 2, height: 2 });
    expect([...write.bytes]).toEqual([0, 0, 0, 0]);
    rgba.fill(255);
    expect(await adapter.paintMask('doc-1', 'ink', rectangle, true)).toEqual({ modified: false });
    expect(bridge.ingestNativeDirtyRect).toHaveBeenCalledTimes(1);
  });

  it('removes a mask and rasterizes text in the history', async () => {
    const words = { ...ink, id: 'words', type: 'text', textData: { text: 'a' }, hasMask: true } as LayerItem;
    const { kit, layersRef } = fakeKit([words]);
    const adapter = createLayerEffectsAdapter(kit);
    await adapter.removeMask('doc-1', 'words');
    expect(bridge.removeNativeLayerMask).toHaveBeenCalledWith('doc-1', 'words', false, true);
    expect(layersRef.current[0].hasMask).toBeUndefined();
    await adapter.rasterizeLayer('doc-1', 'words');
    expect(layersRef.current[0]).toMatchObject({ type: 'raster' });
    expect(layersRef.current[0].textData).toBeUndefined();
    expect(bridge.syncNativeLayers).toHaveBeenCalledWith('doc-1', layersRef.current, 'words', {
      recordHistory: true, historyLabel: 'Rasterize Layer',
    });
  });
});
