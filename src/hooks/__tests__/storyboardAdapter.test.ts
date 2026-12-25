import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../types/editor';

const bridge = vi.hoisted(() => ({
  flattenNativeDocument: vi.fn(),
  ingestNativeDirtyRect: vi.fn(),
  syncNativeLayers: vi.fn(),
}));
const text = vi.hoisted(() => ({
  textReplacements: vi.fn(),
}));

vi.mock('../../utils/nativeEngineBridge', () => bridge);
vi.mock('../../utils/vectorLayerRenderer', () => text);

import { useDocumentStore } from '../../stores';
import type { AdapterKit } from '../mcp/adapterKit';
import { createStoryboardAdapter } from '../mcp/storyboardAdapter';

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null, ...extra }) as LayerItem;

const tl = { cels: { 0: 'ink', 1: 'next' }, currentFrame: 0, totalFrames: 2 } as unknown as AnimationTimeline;

function setup() {
  const layers = [layer('ink'), layer('next'), layer('layer-bg')];
  const setLayers = vi.fn();
  const ensureActive = vi.fn();
  let n = 0;
  const kit = {
    props: () => ({ layersRef: { current: layers } }),
    layerById: (id: string) => layers.find((l) => l.id === id),
    ensureActive,
    setLayers,
    requireResult: <T,>(result: T | null, message: string) => {
      if (!result) throw new Error(message);
      return result;
    },
    newAgentLayerId: () => `agent-${n++}`,
    currentTimeline: () => tl,
  } as unknown as AdapterKit;
  return { adapter: createStoryboardAdapter(kit), layers, setLayers };
}

const words = { text: 'Hello', x: 10.4, y: 20.6, size: 14, maxWidth: 200 };

describe('storyboard adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDocumentStore.setState({ dimensions: { width: 640, height: 480 }, colorMode: 'color' } as never);
    bridge.syncNativeLayers.mockResolvedValue({ layers: [] });
    bridge.ingestNativeDirtyRect.mockResolvedValue({ layers: [] });
  });

  it('adds every layer above the others with one recorded call', async () => {
    const { adapter, setLayers } = setup();
    const ids = await adapter.addLayers('doc-1', [
      { kind: 'folder', name: 'Storyboard' },
      { kind: 'text', name: 'notes', parent: 0, text: words },
      { kind: 'raster', name: 'drawing', parent: 0 },
      { kind: 'cel', name: '', frame: 6 },
    ]);
    expect(bridge.syncNativeLayers).toHaveBeenCalledTimes(1);
    const [docId, sent, active, options] = bridge.syncNativeLayers.mock.calls[0];
    expect(docId).toBe('doc-1');
    expect(options).toEqual({ recordHistory: true, historyLabel: 'Agent: storyboard' });
    expect(sent.map((l: LayerItem) => l.id)).toEqual([...ids, 'ink', 'next', 'layer-bg']);
    expect(sent[0]).toMatchObject({ type: 'folder', blendMode: 'pass-through', parentId: null });
    expect(sent[1]).toMatchObject({ type: 'text', parentId: ids[0], textData: { text: 'Hello', x: 10, y: 21, fontSize: 14 } });
    expect(sent[3]).toMatchObject({ type: 'raster', name: 'Cel Frame 7' });
    expect(ids[3]).toMatch(/^layer-cel-/);
    expect(active).toBe(ids[2]);
    expect(setLayers).toHaveBeenCalledWith(sent);
  });

  it('leaves the editor alone when the engine refuses the layers', async () => {
    const { adapter, setLayers } = setup();
    bridge.syncNativeLayers.mockResolvedValueOnce(null);
    await expect(adapter.addLayers('doc-1', [{ kind: 'raster', name: 'a' }])).rejects.toThrow(/could not be added/);
    expect(setLayers).not.toHaveBeenCalled();
  });

  it('looks for drawings without the paper, and renders only the layers asked for', async () => {
    const { adapter } = setup();
    bridge.flattenNativeDocument.mockResolvedValueOnce({ width: 1, height: 1, rgba: new Uint8Array(4) });
    expect(await adapter.hasArtwork('doc-1', 0)).toBe(false);
    expect(bridge.flattenNativeDocument).toHaveBeenLastCalledWith('doc-1', {
      maxDim: 1024, fillWhiteBackground: false, celVisibilityOverrides: { ink: true, next: false, 'layer-bg': false },
    });
    bridge.flattenNativeDocument.mockResolvedValueOnce({ width: 1, height: 1, rgba: new Uint8Array([0, 0, 0, 3]) });
    expect(await adapter.hasArtwork('doc-1', 1)).toBe(true);
    bridge.flattenNativeDocument.mockResolvedValueOnce(null);
    await expect(adapter.hasArtwork('doc-1', 0)).rejects.toThrow(/could not be read/);

    bridge.flattenNativeDocument.mockResolvedValueOnce({ width: 1, height: 1, rgba: new Uint8Array(4) });
    await adapter.renderLayers('doc-1', ['next'], 512);
    expect(bridge.flattenNativeDocument).toHaveBeenLastCalledWith('doc-1', {
      maxDim: 512, fillWhiteBackground: false, celVisibilityOverrides: { ink: false, next: true, 'layer-bg': false },
    });
  });
});

describe('storyboard adapter, one step for the artist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDocumentStore.setState({ dimensions: { width: 640, height: 480 }, colorMode: 'color' } as never);
    bridge.syncNativeLayers.mockResolvedValue({ layers: [] });
    text.textReplacements.mockImplementation((layerId: string) => [
      { layerId, x: 0, y: 0, width: 1, height: 1, bytes: new Uint8Array(4) },
    ]);
  });

  it('adds the layers, their pictures and words and the timing together', async () => {
    const { adapter } = setup();
    const timing = (ids: string[]) => ({ ...tl, cels: { 0: 'ink', 1: ids[1] } });
    const ids = await adapter.addLayers(
      'doc-1',
      [{ kind: 'raster', name: 'page', picture: { width: 2, height: 1, rgba: new Uint8Array(8) } }, { kind: 'cel', name: '', frame: 1, text: words }],
      { notes: { layerId: 'ink', text: words }, timing }
    );
    expect(bridge.syncNativeLayers).toHaveBeenCalledTimes(1);
    const options = bridge.syncNativeLayers.mock.calls[0][3];
    expect(options.replacements.map((r: { layerId: string }) => r.layerId)).toEqual([ids[0], ids[1], 'ink']);
    expect(options.timeline).toEqual({ before: tl, after: timing(ids) });
    expect(bridge.ingestNativeDirtyRect).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().animationTimeline).toEqual(timing(ids));
  });

  it('shows a drawing inside a folder in the onion preview', async () => {
    const { adapter, layers } = setup();
    layers.splice(0, 1, layer('ink', { parentId: 'folder' }), layer('folder', { type: 'folder' }));
    bridge.flattenNativeDocument.mockResolvedValue({ width: 1, height: 1, rgba: new Uint8Array(4) });
    await adapter.renderLayers('doc-1', ['ink'], 64);
    const overrides = bridge.flattenNativeDocument.mock.calls[0][1].celVisibilityOverrides;
    expect(overrides).toMatchObject({ ink: true, folder: true, next: false });
  });
});
