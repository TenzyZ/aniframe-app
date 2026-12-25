import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem, TextLayerData } from '../../types/editor';
import { createDefaultPageFrame } from '../../utils/frameEngine';

const native = vi.hoisted(() => ({
  clearNativeLayer: vi.fn(async () => ({})),
  createNativeDocument: vi.fn(),
  duplicateNativeLayer: vi.fn(async () => ({})),
  mergeNativeDown: vi.fn(async () => ({})),
  mergeNativeFolder: vi.fn(async (..._args: unknown[]) => ({})),
  requestNativeThumbnails: vi.fn(async () => {}),
  setNativeBackgroundColor: vi.fn(),
  switchNativeDocument: vi.fn(),
  syncNativeDocumentMeta: vi.fn(),
  syncNativeLayers: vi.fn(async (..._args: unknown[]) => ({})),
}));
const text = vi.hoisted(() => ({
  syncVectorObjectLayerToGrid: vi.fn(async () => {}),
  textReplacements: vi.fn((layerId: string) => [{ layerId, x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array(4) }]),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useCallback: <T>(fn: T) => fn,
}));
vi.mock('../../utils/nativeEngineBridge', () => native);
vi.mock('../../utils/vectorLayerRenderer', () => text);

import { uiStoreActions } from '../../stores';
import { useLayerDocumentOps } from '../layerManager/useLayerDocumentOps';
import { useLayerSpecialLayers } from '../layerManager/useLayerSpecialLayers';

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null, ...extra }) as LayerItem;
const words = { text: 'Hello', x: 1, y: 2, fontSize: 20, color: '#000000' } as TextLayerData;

function context(layers: LayerItem[]) {
  const ref = <T>(current: T) => ({ current });
  return {
    dimensionsRef: ref({ width: 100, height: 100 }),
    activeSessionIdRef: ref('doc-1'),
    layersSessionIdRef: ref('doc-1'),
    thumbDebounceTimersRef: ref(new Map()),
    layersRef: ref(layers),
    activeLayerId: layers[0].id,
    activeLayerIdRef: ref(layers[0].id),
    suppressHistoryDepthRef: ref(0),
    setLayers: vi.fn(),
    setActiveLayerId: vi.fn(),
    setSelectedLayerIds: vi.fn(),
    recordLayerHistory: vi.fn(),
  };
}

function special(layers: LayerItem[]) {
  const ctx = context(layers);
  return { ctx, hook: useLayerSpecialLayers(ctx as never, vi.fn()) };
}

const written = () => native.syncNativeLayers.mock.calls as unknown as Array<[string, LayerItem[], string, Record<string, unknown>]>;
const oneRecordedWrite = async () => {
  await vi.waitFor(() => expect(native.syncNativeLayers).toHaveBeenCalledTimes(1));
  const [, layers, , options] = written()[0];
  expect(options.recordHistory).toBe(true);
  return { layers, options };
};

beforeEach(() => vi.clearAllMocks());

describe('text the artist edits is one undo step', () => {
  it('writes new words and their pixels together', async () => {
    const { hook } = special([layer('words', { type: 'text', textData: words })]);
    hook.upsertTextLayer({ ...words, text: 'Bye' }, 'words');
    const { layers, options } = await oneRecordedWrite();
    expect(layers[0].textData?.text).toBe('Bye');
    expect(options.replacements).toEqual([expect.objectContaining({ layerId: 'words' })]);
    expect(text.syncVectorObjectLayerToGrid).not.toHaveBeenCalled();
  });

  it('adds a new text layer and its pixels together', async () => {
    const { hook } = special([layer('ink')]);
    const created = hook.upsertTextLayer(words, null);
    const { layers, options } = await oneRecordedWrite();
    expect(layers.map((l) => l.id)).toEqual([created.id, 'ink']);
    expect(created).toMatchObject({ type: 'text', textData: words });
    expect(options.replacements).toEqual([expect.objectContaining({ layerId: created.id })]);
  });

  it('rasterizes without blanking the words on undo', async () => {
    const { hook } = special([layer('words', { type: 'text', textData: words })]);
    expect(hook.rasterizeLayer('words')).toBe(true);
    const { layers, options } = await oneRecordedWrite();
    expect(layers[0]).toMatchObject({ type: 'raster' });
    expect(options.replacements).toEqual([expect.objectContaining({ layerId: 'words' })]);
    expect(text.syncVectorObjectLayerToGrid).not.toHaveBeenCalled();
  });
});

describe('manual frame folders can be undone', () => {
  const folder = () =>
    layer('page', { type: 'frame-folder', comicFrames: [createDefaultPageFrame('page', 100, 100, 72, 2)] });

  it('records creating one', async () => {
    const { hook } = special([layer('ink')]);
    hook.createFrameFolder([createDefaultPageFrame('', 100, 100, 72, 2)]);
    await oneRecordedWrite();
  });

  it('records a cut in the same folder', async () => {
    const { hook } = special([folder()]);
    expect(hook.divideFrameFolder('page', { x: 50, y: 0 }, { x: 50, y: 100 }, 72).divided).toBe(true);
    await oneRecordedWrite();
  });

  it('records a cut into two folders, with the drawings copied, as one step', async () => {
    const { hook } = special([folder(), layer('drawing', { parentId: 'page' })]);
    expect(hook.divideFrameFolder('page', { x: 50, y: 0 }, { x: 50, y: 100 }, 72, 'split-folders').divided).toBe(true);
    const { layers, options } = await oneRecordedWrite();
    const copy = layers.find((l) => l.id !== 'drawing' && l.type === 'raster')!;
    expect(options.copies).toEqual([{ from: 'drawing', to: copy.id }]);
    expect(native.duplicateNativeLayer).not.toHaveBeenCalled();
  });
});

describe('Merge Folder says what it cannot keep', () => {
  const merge = async (child: Partial<LayerItem>, accept = true) => {
    const ctx = context([layer('group', { type: 'folder' }), layer('child', { parentId: 'group', ...child })]);
    const warn = vi.spyOn(uiStoreActions, 'confirmDialog').mockReset().mockResolvedValue(accept);
    const result = await useLayerDocumentOps(ctx as never, { updateLayerThumbnail: vi.fn() }).mergeFolder('group');
    return { warn, ctx, result };
  };
  const rich = { toneEnabled: true, expressionColor: 'gray', styles: { stroke: { enabled: true } } as never } as const;

  it('warns about screentone, styles and grey display', async () => {
    const { warn } = await merge(rich);
    expect(warn).toHaveBeenCalledTimes(1);
    const { message } = warn.mock.calls[0][0];
    for (const lost of ['Screentone', 'layer styles', 'grey or monochrome']) expect(message).toContain(lost);
    expect(native.mergeNativeFolder).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the artist declines', async () => {
    const { ctx, result } = await merge(rich, false);
    expect(result).toBe(false);
    expect(ctx.setLayers).not.toHaveBeenCalled();
    expect(native.mergeNativeFolder).not.toHaveBeenCalled();
  });

  it('stays quiet when nothing is lost', async () => {
    const { warn } = await merge({});
    expect(warn).not.toHaveBeenCalled();
    expect(native.mergeNativeFolder).toHaveBeenCalledTimes(1);
  });
});
