import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTestXml } from '../../utils/__tests__/svgTestXml';
import type { LayerItem } from '../../types/editor';

const native = vi.hoisted(() => ({
  addNativeLayer: vi.fn(async () => null),
  alertDialog: vi.fn(async (_options: unknown) => undefined),
  setDocuments: vi.fn((_update: (tabs: unknown[]) => unknown[]) => undefined),
  importNativeImageLayer: vi.fn(async () => null),
  commitNativeVectorEdit: vi.fn(async (_doc: string, layerId: string, edit: { add: { name?: string }[] }, _options: unknown) => ({
    modified: true, layerId, addedIds: ['svg-1'], strokes: edit.add.map((s) => ({ ...s, layerId, id: 'svg-1' })),
  })),
  ingestNativeDirtyRect: vi.fn(async () => null),
  syncNativeLayers: vi.fn(async (..._args: unknown[]) => ({})),
  duplicateNativeLayer: vi.fn(async () => null),
  nativeSelectionCopy: vi.fn(async () => true),
  nativeSelectionPaste: vi.fn(async () => null),
  requestNativeThumbnails: vi.fn(async () => undefined),
  mergeNativeDown: vi.fn(async () => null),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useCallback: <T>(fn: T) => fn,
  useRef: <T>(current: T) => ({ current }),
}));
vi.mock('../../utils/nativeEngineBridge', () => native);
vi.mock('../../stores', () => ({
  useToolStore: { getState: () => ({ primaryColor: '#abcdef' }) },
  uiStoreActions: { alertDialog: native.alertDialog },
  documentStoreActions: { markDocumentDirty: vi.fn(), setDocuments: native.setDocuments },
}));
vi.mock('../../utils/collabEditGuard', () => ({ guardCollabEdit: () => true }));
vi.mock('../../services/toneTextureLibrary', () => ({ ensureToneTextureRegistered: vi.fn() }));

import { useLayerClipboard } from '../layerManager/useLayerClipboard';
import { useLayerDocumentOps } from '../layerManager/useLayerDocumentOps';

const ink = { id: 'ink', name: 'Ink', type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null } as LayerItem;
const lines = {
  ...ink, id: 'lines', name: 'Lines', type: 'vector',
  vectorStrokes: [{ id: 's1' }],
} as LayerItem;

function clipboard(layers: LayerItem[]) {
  const layersRef = { current: layers };
  const activeSessionIdRef = { current: 'doc-1' };
  const setActiveLayerId = vi.fn();
  const hooks = useLayerClipboard({
    activeSessionIdRef, defaultToneFrequencyRef: { current: 60 }, layersRef,
    dimensionsRef: { current: { width: 20, height: 10 } },
    activeLayerIdRef: { current: layers[0].id }, setLayers: vi.fn(), setActiveLayerId,
  } as never);
  return { hooks, layersRef, activeSessionIdRef, setActiveLayerId };
}

beforeEach(() => vi.clearAllMocks());

describe('SVG files opened by hand or dropped in the layer list', () => {
  const file = () => new File(['<svg width="20" height="10"><circle id="dot" r="3" fill="currentColor"/><text>hi</text></svg>'], 'logo.SVG');
  beforeEach(() => {
    vi.stubGlobal('DOMParser', class {
      parseFromString(xml: string) {
        return { documentElement: parseTestXml(xml), getElementsByTagName: () => [] };
      }
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('adds the editable drawing in one step, selects it and shows the simplifications', async () => {
    const { hooks, layersRef, setActiveLayerId } = clipboard([lines, ink]);
    const created = await hooks.importImageFileAsLayer(file(), { targetLayerId: 'ink', position: 'above' });
    expect(native.importNativeImageLayer).not.toHaveBeenCalled();
    expect(native.commitNativeVectorEdit).toHaveBeenCalledTimes(1);
    expect(native.commitNativeVectorEdit.mock.calls[0][3]).toMatchObject({
      newLayer: { layer: { type: 'vector', id: created.id }, insertIndex: 1 },
    });
    expect(layersRef.current[1]).toMatchObject({
      id: created.id, type: 'vector', vectorStrokes: [{ name: 'dot', id: 'svg-1', fillColor: '#abcdef' }],
    });
    expect(setActiveLayerId).toHaveBeenCalledWith(created.id);
    expect(native.alertDialog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('text') }));
  });

  it('does not create a blank layer after a failed commit or put it in a different tab', async () => {
    const { hooks, layersRef, activeSessionIdRef } = clipboard([ink]);
    native.commitNativeVectorEdit.mockRejectedValueOnce(new Error('commit refused'));
    await expect(hooks.importImageFileAsLayer(file())).rejects.toThrow();
    expect(layersRef.current).toEqual([ink]);
    const pending = hooks.importImageFileAsLayer(file());
    activeSessionIdRef.current = 'doc-2';
    await expect(pending).rejects.toThrow();
    expect(native.commitNativeVectorEdit).toHaveBeenCalledTimes(1);
    expect(layersRef.current).toEqual([ink]);
  });

  it('keeps the drawing on its own tab when the artist opens another while it is drawn', async () => {
    const { hooks, layersRef, activeSessionIdRef, setActiveLayerId } = clipboard([ink]);
    const draw = native.commitNativeVectorEdit.getMockImplementation()!;
    native.commitNativeVectorEdit.mockImplementationOnce(async (...args) => {
      activeSessionIdRef.current = 'doc-2';
      layersRef.current = [lines];
      return draw(...args);
    });
    const { id } = await hooks.importImageFileAsLayer(file());
    expect(layersRef.current).toEqual([lines]);
    expect(setActiveLayerId).not.toHaveBeenCalled();
    const [first, second] = native.setDocuments.mock.calls[0][0]([{ id: 'doc-1', layers: [ink] }, { id: 'doc-2', layers: [lines] }]);
    expect(first).toMatchObject({ isDirty: true, layers: [{ id, type: 'vector', vectorStrokes: [{ id: 'svg-1' }] }, ink] });
    expect(second).toEqual({ id: 'doc-2', layers: [lines] });
  });
});

describe('layers added by the artist', () => {
  it('commits a 3D bake with its pixels as one undo step', async () => {
    const bytes = new Uint8ClampedArray(2 * 2 * 4).fill(7);
    const canvas = {
      width: 2, height: 2,
      getContext: () => ({ getImageData: () => ({ data: bytes }) }),
    } as unknown as HTMLCanvasElement;
    const { hooks } = clipboard([ink]);
    const id = hooks.pasteLayerFromCanvas(canvas, 'Bake');
    await vi.waitFor(() => expect(native.requestNativeThumbnails).toHaveBeenCalled());
    expect(native.syncNativeLayers).toHaveBeenCalledTimes(1);
    const [docId, layers, activeId, options] = native.syncNativeLayers.mock.calls[0] as unknown as [
      string, LayerItem[], string, { replacements: { layerId: string; width: number }[] },
    ];
    expect([docId, activeId, layers.map((l) => l.id)]).toEqual(['doc-1', id, [id, 'ink']]);
    expect(options).toMatchObject({ recordHistory: true, byArtist: true, historyLabel: 'Bake' });
    expect(options.replacements).toMatchObject([{ layerId: id, x: 0, y: 0, width: 2, height: 2 }]);
    expect(native.addNativeLayer).not.toHaveBeenCalled();
    expect(native.ingestNativeDirtyRect).not.toHaveBeenCalled();
  });

  it('pastes a copied vector layer as a vector layer with its strokes', async () => {
    const { hooks, layersRef } = clipboard([lines]);
    hooks.copyLayer('lines');
    const pasted = await hooks.pasteLayer();
    const layer = layersRef.current.find((l) => l.id === pasted.layerId);
    expect(layer).toMatchObject({ type: 'vector', vectorStrokes: [{ id: 's1' }] });
    expect(native.duplicateNativeLayer).toHaveBeenCalledWith('doc-1', 'lines', pasted.layerId, true);
  });
});

describe('merging down around vector layers', () => {
  const paint = { ...ink, id: 'paint' } as LayerItem;
  const top = { ...ink, id: 'top' } as LayerItem;
  function ops() {
    const layersRef = { current: [top, lines, paint] };
    const hooks = useLayerDocumentOps({
      activeSessionIdRef: { current: 'doc-1' }, layersSessionIdRef: { current: 'doc-1' }, layersRef,
      activeLayerIdRef: { current: 'top' }, setLayers: vi.fn(), setActiveLayerId: vi.fn(), setSelectedLayerIds: vi.fn(),
    } as never, {} as never);
    return { hooks, layersRef };
  }

  it('never merges paint into a vector layer, nor past it', () => {
    const { hooks, layersRef } = ops();
    expect(hooks.mergeDown('top')).toBeNull();
    expect(layersRef.current).toHaveLength(3);
    expect(native.mergeNativeDown).not.toHaveBeenCalled();
  });

  it('bakes a vector layer into the paint below', () => {
    const { hooks } = ops();
    expect(hooks.mergeDown('lines')).toEqual({ targetId: 'paint', removedId: 'lines' });
    expect(native.mergeNativeDown).toHaveBeenCalledWith('doc-1', 'lines');
  });
});
