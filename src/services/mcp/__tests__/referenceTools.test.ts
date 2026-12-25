import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { useSubViewStore, type SubViewImageItem } from '../../../stores/useSubViewStore';
import { decodePng, type Rgba } from '../../../utils/pixelPatch';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import type { RasterAdapter } from '../tools/raster';

const hydrate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../stores/useSubViewStore', async (original) => ({
  ...(await original<typeof import('../../../stores/useSubViewStore')>()),
  hydrateSubViewImages: hydrate,
}));

const ctx = { sessionId: 's', requestId: 'r', docId: 'doc-1' };
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];

const dataUrl = (width: number, height: number, ...pixels: number[][]) =>
  `data:image/png;base64,${bytesToBase64(encodeRgbaPng(width, height, new Uint8ClampedArray(pixels.flat())))}`;

const item = (id: string, extra: Partial<SubViewImageItem> = {}) =>
  ({ id, name: `${id}.png`, src: dataUrl(2, 2, RED, BLUE, CLEAR, RED), width: 2, height: 2, zoom: 3, ...extra }) as SubViewImageItem;

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

function setup() {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 8, height: 4, colorMode: 'color', activeLayerId: 'ink',
    layers: [layer('ink'), layer('cel-a'), layer('cel-b')],
    timeline: {
      fps: 12, totalFrames: 24, currentFrame: 0, cels: { 0: 'cel-a', 6: 'cel-b' },
      onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
      isPlaying: false, loop: true,
    },
  };
  const raster = {
    readLayer: vi.fn<RasterAdapter['readLayer']>(async () => null),
    writeRect: vi.fn<RasterAdapter['writeRect']>(async () => {}),
    decodePicture: vi.fn<RasterAdapter['decodePicture']>(async (bytes) => decodePng(bytes)),
    render: vi.fn<RasterAdapter['render']>(async () => ({ width: 8, height: 4, rgba: new Uint8ClampedArray(8 * 4 * 4) })),
  } satisfies RasterAdapter;
  const files = {
    importImage: vi.fn(async (_doc: string, request: { bytes: Uint8Array; beforeCommit?: () => Promise<void> }) => {
      await request.beforeCommit?.();
      return { layerId: 'layer-new', x: 1, y: 2, width: 4, height: 4 };
    }),
  };
  const editor = { history: 1, references: true };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `1:e${editor.history}`,
    getHistoryPosition: async () => 0,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(),
    groups: { raster, files },
  } as unknown as McpEditorAdapter;
  const options = { get references() { return editor.references; } };
  const run = (name: string, args: Record<string, unknown> = {}) => dispatchMcpTool(ctx, name, args, adapter, options);
  const place = async (args: Record<string, unknown>) =>
    run('reference_place', { expectedRevision: computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1')), ...args });
  return { snapshot, raster, files, adapter, editor, run, place };
}

const data = (res: { structuredContent?: unknown }) => res.structuredContent as Record<string, any>;
const text = (res: { content: Array<{ type: string; text?: string }> }) => res.content.map((c) => c.text ?? '').join(' ');
const picture = (res: { content: Array<{ type: string; data?: string }> }): Rgba =>
  decodePng(Uint8Array.from(atob(res.content.find((c) => c.type === 'image')!.data!), (c) => c.charCodeAt(0)));

beforeEach(() => {
  hydrate.mockReset();
  useReferenceOverlayStore.getState().clear('doc-1');
  useSubViewStore.setState({ items: [item('sheet'), item('face')], activeId: 'face' });
});

describe('the References panel for agents', () => {
  it('refuses every reference tool until the artist shares the panel, and says what to ask', async () => {
    const { run, place, editor, raster, files } = setup();
    editor.references = false;
    for (const res of [
      await run('reference_list'),
      await run('reference_view', { id: 'sheet' }),
      await run('reference_color', { id: 'sheet', x: 0, y: 0 }),
      await place({ id: 'sheet', as: 'layer' }),
    ]) {
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/robot button.*Share References.*Nothing was changed/);
    }
    expect(raster.decodePicture).not.toHaveBeenCalled();
    expect(files.importImage).not.toHaveBeenCalled();
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('lists names and sizes, never the pictures', async () => {
    const { run } = setup();
    const res = await run('reference_list');
    expect(data(res).references).toEqual([
      { id: 'sheet', name: 'sheet.png', width: 2, height: 2, active: false },
      { id: 'face', name: 'face.png', width: 2, height: 2, active: true },
    ]);
    expect(JSON.stringify(res)).not.toContain('base64');
  });

  it('shows a picture, or a crop of it pixel for pixel, or a smaller copy', async () => {
    const { run } = setup();
    const whole = picture(await run('reference_view', { id: 'sheet' }));
    expect([whole.width, whole.height, ...whole.rgba]).toEqual([2, 2, ...[RED, BLUE, CLEAR, RED].flat()]);
    const crop = picture(await run('reference_view', { id: 'sheet', crop: { x: 1, y: 0, width: 1, height: 2 } }));
    expect([...crop.rgba]).toEqual([BLUE, RED].flat());

    useSubViewStore.setState({ items: [item('wide', { src: dataUrl(128, 2, ...new Array(256).fill(RED)), width: 128 })] });
    const small = picture(await run('reference_view', { id: 'wide', maxSize: 64 }));
    expect([small.width, small.height]).toEqual([64, 1]);
    expect([...small.rgba.subarray(0, 4)]).toEqual(RED);
  });

  it('refuses an unknown ID and a crop outside the picture', async () => {
    const { run } = setup();
    expect(text(await run('reference_view', { id: 'nope' }))).toMatch(/reference_list/);
    const res = await run('reference_view', { id: 'sheet', crop: { x: 1, y: 0, width: 2, height: 1 } });
    expect(text(res)).toMatch(/inside the 2x2 picture/);
  });

  it('waits for the picture to load from storage, and says when it is gone', async () => {
    const { run } = setup();
    useSubViewStore.setState({ items: [item('sheet', { src: '' })] });
    hydrate.mockImplementationOnce(async () => {
      useSubViewStore.setState({ items: [item('sheet')] });
    });
    expect(picture(await run('reference_view', { id: 'sheet' })).width).toBe(2);

    useSubViewStore.setState({ items: [item('sheet', { src: '' })] });
    const gone = await run('reference_view', { id: 'sheet' });
    expect(gone.isError).toBe(true);
    expect(text(gone)).toMatch(/no longer stored/);
  });

  it('reads the colour around a point, ignoring what is transparent', async () => {
    const { run } = setup();
    expect(data(await run('reference_color', { id: 'sheet', x: 1, y: 0 }))).toMatchObject({ color: '#0000FF', opacity: 1 });
    // Two red, one blue and one transparent pixel.
    expect(data(await run('reference_color', { id: 'sheet', x: 0, y: 0, radius: 1 }))).toMatchObject({ color: '#AA0055', opacity: 0.75 });
    expect(data(await run('reference_color', { id: 'sheet', x: 0, y: 1 }))).toMatchObject({ color: null, opacity: 0 });
    expect(text(await run('reference_color', { id: 'sheet', x: 2, y: 0 }))).toMatch(/inside the 2x2 picture/);
  });

  it('places a crop on a new layer as one change, without touching the panel', async () => {
    const { place, files, adapter } = setup();
    const before = useSubViewStore.getState();
    const res = await place({ id: 'sheet', as: 'layer', crop: { x: 1, y: 0, width: 1, height: 2 }, fit: 'original', x: 1, y: 2, opacity: 0.5 });
    expect(res.isError).toBeFalsy();
    const [docId, request] = files.importImage.mock.calls[0];
    expect(docId).toBe('doc-1');
    expect(request).toMatchObject({ name: 'sheet', fit: 'original', x: 1, y: 2, opacity: 0.5, belowLayerId: null });
    expect([...decodePng(request.bytes).rgba]).toEqual([BLUE, RED].flat());
    expect(data(res)).toMatchObject({ layerId: 'layer-new', revision: expect.any(String) });
    expect(adapter.afterAgentEdit).toHaveBeenCalledOnce();
    expect(useSubViewStore.getState()).toBe(before);
  });

  it('puts a picture into the drawing at a frame without moving the playhead', async () => {
    const { place, raster, snapshot } = setup();
    const res = await place({ id: 'sheet', as: 'cel', frame: 6, fit: 'original', x: 0, y: 0, opacity: 0.5 });
    expect(res.isError).toBeFalsy();
    const [, layerId, rect, rgba] = raster.writeRect.mock.calls[0];
    expect([layerId, rect]).toEqual(['cel-b', { x: 0, y: 0, width: 2, height: 2 }]);
    expect([...rgba.subarray(0, 4)]).toEqual([255, 0, 0, 128]);
    expect(snapshot.timeline!.currentFrame).toBe(0);
    expect(text(await place({ id: 'sheet', as: 'cel' }))).toMatch(/frame/);
  });

  it('shows a picture as the tracing guide, scaled to fit, outside the document', async () => {
    const { place, raster, files } = setup();
    const res = await place({ id: 'sheet', as: 'guide' });
    expect(res.isError).toBeFalsy();
    expect(useReferenceOverlayStore.getState().guides['doc-1']).toMatchObject({
      x: 2, y: 0, width: 4, height: 4, opacity: 0.5, visible: true, fromReferences: true,
    });
    expect(raster.writeRect).not.toHaveBeenCalled();
    expect(files.importImage).not.toHaveBeenCalled();
  });

  it('keeps a reference guide out of previews once the panel is no longer shared', async () => {
    const { place, run, editor } = setup();
    await place({ id: 'sheet', as: 'guide' });
    const drawn = async () => picture(await run('full_preview', { guide: true })).rgba.some((v) => v > 0);
    expect(await drawn()).toBe(true);
    // Moving the guide does not make it any less one of the artist's pictures.
    await run('guide_set', { x: 1 });
    editor.references = false;
    expect(await drawn()).toBe(false);
  });

  it('gives and changes nothing when sharing is turned off during a call', async () => {
    const off = (test: ReturnType<typeof setup>) =>
      test.raster.decodePicture.mockImplementation(async (bytes) => {
        test.editor.references = false;
        return decodePng(bytes);
      });
    for (const call of [
      (t: ReturnType<typeof setup>) => t.run('reference_view', { id: 'sheet' }),
      (t: ReturnType<typeof setup>) => t.run('reference_color', { id: 'sheet', x: 0, y: 0 }),
      (t: ReturnType<typeof setup>) => t.place({ id: 'sheet', as: 'guide' }),
      (t: ReturnType<typeof setup>) => t.place({ id: 'sheet', as: 'cel', frame: 0 }),
      (t: ReturnType<typeof setup>) => t.place({ id: 'sheet', as: 'layer', crop: { x: 0, y: 0, width: 1, height: 1 } }),
    ]) {
      const test = setup();
      off(test);
      const res = await call(test);
      expect(res.isError).toBe(true);
      expect(res.content.some((c) => c.type === 'image')).toBe(false);
      expect(test.raster.writeRect).not.toHaveBeenCalled();
      expect(test.adapter.afterAgentEdit).not.toHaveBeenCalled();
      expect(useReferenceOverlayStore.getState().guides['doc-1']).toBeUndefined();
    }
    // A whole picture reaches the layer import undecoded, so the last check is right before the commit.
    const test = setup();
    test.files.importImage.mockImplementation(async (_doc, request) => {
      test.editor.references = false;
      await request.beforeCommit?.();
      return { layerId: 'layer-new', x: 0, y: 0, width: 2, height: 2 };
    });
    expect((await test.place({ id: 'sheet', as: 'layer' })).isError).toBe(true);
    expect(test.adapter.afterAgentEdit).not.toHaveBeenCalled();
  });

  it('is offered on both kinds of access, without paths or files', () => {
    for (const access of ['document', 'link', 'link-no-files'] as const) {
      expect(buildMcpToolDefinitions(access).map((d) => d.name)).toEqual(
        expect.arrayContaining(['reference_list', 'reference_view', 'reference_color', 'reference_place'])
      );
    }
  });
});

describe('a failed batch', () => {
  it('names the tracing guide it leaves over the canvas', async () => {
    const { run, snapshot, adapter } = setup();
    const res = await run('batch_edit', {
      expectedRevision: computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1')),
      steps: [
        { tool: 'reference_place', arguments: { id: 'face', as: 'guide' } },
        { tool: 'layer_clear', arguments: { layerId: 'gone' } },
      ],
    });
    expect(useReferenceOverlayStore.getState().guides['doc-1']).toBeDefined();
    expect(data(res).error).toMatch(/these ran and stay.*reference_place \(step 1\)/);
  });
});
