import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';

const bridge = vi.hoisted(() => ({
  nativePushHistoryMeta: vi.fn(),
  setNativeBackgroundColor: vi.fn(),
  setNativeCanvasTexture: vi.fn(),
}));

vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/nativeEngineBridge')>()),
  ...bridge,
}));

import { documentStoreActions, useDocumentStore } from '../../stores';
import { createDefaultPerspectiveRuler } from '../../utils/perspectiveMath';
import type { AdapterKit } from '../mcp/adapterKit';
import { createCanvasSetupAdapter } from '../mcp/canvasSetupAdapter';

function setup() {
  const layers = [{ id: 'layer-bg', backgroundColor: '#ffffff', thumbnailUrl: 'old' } as LayerItem];
  const setLayers = vi.fn();
  const handleResizeCanvas = vi.fn(async (options: { width: number; height: number }) => {
    documentStoreActions.setDimensions(options, 'doc-1');
    return { layers: [] } as unknown;
  });
  const kit = {
    props: () => ({ layersRef: { current: layers }, handleResizeCanvas }),
    ensureActive: vi.fn(),
    setLayers,
    requireResult: <T,>(result: T | null, message: string) => {
      if (!result) throw new Error(message);
      return result;
    },
    liveActiveLayerId: () => 'ink',
  } as unknown as AdapterKit;
  return { adapter: createCanvasSetupAdapter(kit), setLayers, handleResizeCanvas };
}

describe('canvas setup adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDocumentStore.setState({
      activeDocumentId: 'doc-1',
      documents: [{ id: 'doc-1', name: 'Doc' } as never],
      dimensions: { width: 640, height: 480 },
      perspectiveRuler: null,
      straightRuler: null,
      canvasTexture: null,
    });
  });

  it('resizes through the app command and puts the editor back when the engine fails', async () => {
    const { adapter, handleResizeCanvas } = setup();
    await adapter.resize('doc-1', { width: 100, height: 50 });
    expect(handleResizeCanvas).toHaveBeenCalledWith({ width: 100, height: 50 });
    handleResizeCanvas.mockImplementationOnce(async (options) => {
      documentStoreActions.setDimensions(options, 'doc-1');
      throw new Error('out of memory');
    });
    await expect(adapter.resize('doc-1', { width: 9, height: 9 })).rejects.toThrow('out of memory');
    expect(useDocumentStore.getState().dimensions).toEqual({ width: 100, height: 50 });
  });

  it('records the paper colour and texture in native history', async () => {
    const { adapter, setLayers } = setup();
    bridge.setNativeBackgroundColor.mockResolvedValueOnce({ layers: [{ id: 'layer-bg', thumbnailUrl: 'new' }] });
    await adapter.setPaper('doc-1', 'layer-bg', '#112233');
    expect(bridge.setNativeBackgroundColor).toHaveBeenCalledWith('doc-1', 'layer-bg', '#112233', true);
    expect(setLayers).toHaveBeenCalledWith([{ id: 'layer-bg', backgroundColor: '#112233', thumbnailUrl: 'new' }]);

    const texture = { textureId: 'sketch-tooth' as const, strength: 0.5, scale: 1 };
    bridge.setNativeCanvasTexture.mockResolvedValueOnce({ layers: [] });
    await adapter.setTexture('doc-1', texture);
    expect(bridge.setNativeCanvasTexture).toHaveBeenCalledWith('doc-1', texture, true);
    expect(adapter.getTexture()).toEqual(texture);
    bridge.setNativeCanvasTexture.mockResolvedValueOnce(null);
    await expect(adapter.setTexture('doc-1', null)).rejects.toThrow(/could not be changed/);
    expect(adapter.getTexture()).toEqual(texture);
  });

  it('adds one ruler history step and takes the ruler back if that fails', async () => {
    const { adapter } = setup();
    const ruler = createDefaultPerspectiveRuler('1-point', { width: 640, height: 480 });
    bridge.nativePushHistoryMeta.mockResolvedValueOnce({});
    await adapter.setPerspective('doc-1', ruler);
    expect(bridge.nativePushHistoryMeta).toHaveBeenCalledWith({
      docId: 'doc-1', actionType: 'ruler', label: 'Add Perspective Ruler', layerId: 'ink',
      documentStateDelta: { beforePerspectiveRuler: null, afterPerspectiveRuler: ruler },
    });
    expect(adapter.getPerspective()).toBe(ruler);
    bridge.nativePushHistoryMeta.mockResolvedValueOnce(null);
    await expect(adapter.setPerspective('doc-1', null)).rejects.toThrow(/undo history/);
    expect(adapter.getPerspective()).toBe(ruler);
  });
});
