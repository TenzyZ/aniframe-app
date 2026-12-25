import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { decodePng, type Rgba } from '../../../utils/pixelPatch';
import { validateAgainstSchema } from '../mcpSchema';
import { textResult, type McpEditorSnapshot, type McpTool, type McpToolContext } from '../mcpToolKit';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import { checkpointTools } from '../tools/checkpoints';
import { rasterTools, type RasterAdapter } from '../tools/raster';
import { referenceOverlayTools } from '../tools/referenceOverlay';

const tool = (name: string): McpTool => {
  const found = [...checkpointTools, ...rasterTools, ...referenceOverlayTools].find((t) => t.name === name);
  if (!found) throw new Error(`No tool ${name}`);
  return found;
};

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

const image = (width: number, height: number, ...pixels: number[][]) => ({
  width,
  height,
  rgba: new Uint8ClampedArray(pixels.flat()),
});
const png = ({ width, height, rgba }: Rgba) => bytesToBase64(encodeRgbaPng(width, height, rgba));

function setup() {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 4, height: 4, colorMode: 'color', activeLayerId: 'ink',
    layers: [
      layer('folder', { type: 'folder' }), layer('ink', { parentId: 'folder' }), layer('other'), layer('cel-a'), layer('cel-b'),
      layer('locked', { locked: true }), layer('alpha', { alphaLocked: true }), layer('layer-bg'),
    ],
    timeline: {
      fps: 12, totalFrames: 24, currentFrame: 0, cels: { 0: 'cel-a', 6: 'cel-b', 7: 'cel-b', 8: 'cel-b' },
      onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
      isPlaying: false, loop: true,
    },
  };
  const raster = {
    readLayer: vi.fn<RasterAdapter['readLayer']>(async () => ({ x: 1, y: 1, width: 1, height: 1, rgba: new Uint8ClampedArray([0, 0, 255, 255]) })),
    writeRect: vi.fn<RasterAdapter['writeRect']>(async () => {}),
    decodePicture: vi.fn<RasterAdapter['decodePicture']>(async (bytes) => decodePng(bytes)),
    render: vi.fn<RasterAdapter['render']>(async () => image(1, 1, [10, 20, 30, 40])),
  } satisfies RasterAdapter;
  const files = {
    saveCopy: vi.fn(async (_doc: string, _format: string, name: string) => ({ path: `C:\\Docs\\Aniframe\\${name}.ink`, bytes: 9 })),
    openDocument: vi.fn(async () => 'doc-2'),
    listRestorePoints: vi.fn(async () => [
      { name: 'before ink (2)', file: 'checkpoint - before ink (2).ink', saved: '2026-02-02T00:00:00.000Z' },
      { name: 'before ink', file: 'checkpoint - before ink.ink', saved: '2026-01-01T00:00:00.000Z' },
    ]),
    readImage: vi.fn(async () => encodeRgbaPng(1, 1, new Uint8ClampedArray([255, 0, 0, 255]))),
  };
  const editor = { history: 1, busy: null as string | null, revoked: false };
  const finishWrite = vi.fn(async (summary: string, _ids: string[], extra?: Record<string, unknown>) => textResult(summary, extra));
  const showCanvas = vi.fn(async (docId: string) => textResult('canvas', { documentId: docId }));
  const run = async (name: string, args: Record<string, unknown> = {}, link = true) => {
    const t = tool(name);
    const problem = validateAgainstSchema(args, t.schema);
    if (problem) throw new Error(problem);
    return t.run({
      ctx: { sessionId: 's', requestId: 'r', docId: 'doc-1' },
      args,
      snapshot,
      options: { link, isRevoked: () => editor.revoked },
      adapter: {
        getActiveDocId: () => 'doc-1',
        getHistoryKey: async () => `${editor.history}`,
        getBusyReason: async () => editor.busy,
        isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)!.visible,
        groups: { raster, files },
      },
      readSnapshot: () => snapshot,
      finishWrite,
      showCanvas,
    } as unknown as McpToolContext);
  };
  return { snapshot, raster, files, finishWrite, showCanvas, run, editor };
}

const written = (raster: ReturnType<typeof setup>['raster']) => {
  const [docId, layerId, rect, rgba] = raster.writeRect.mock.calls[0];
  return { docId, layerId, rect, rgba: Array.from(rgba) };
};

beforeEach(() => useReferenceOverlayStore.getState().clear('doc-1'));

describe('restore points', () => {
  it('saves a named copy, lists only restore points and opens the one asked for', async () => {
    const { files, showCanvas, run } = setup();
    const saved = await run('checkpoint_create', { name: 'before ink' });
    expect(files.saveCopy).toHaveBeenCalledWith('doc-1', 'ink', 'checkpoint - before ink');
    expect(saved.structuredContent).toMatchObject({ name: 'before ink' });

    const list = await run('checkpoint_list');
    expect((list.structuredContent!.checkpoints as Array<{ name: string }>).map((c) => c.name)).toEqual(['before ink (2)', 'before ink']);

    await run('checkpoint_restore', { name: 'before ink' });
    expect(files.openDocument).toHaveBeenCalledWith({ file: 'checkpoint - before ink.ink' }, expect.any(Function));
    expect(showCanvas).toHaveBeenCalledWith('doc-2');
  });

  it('refuses an unknown name and file paths', async () => {
    const { run } = setup();
    await expect(run('checkpoint_restore', { name: 'nope' })).rejects.toThrow(/checkpoint_list/);
    await expect(run('checkpoint_create', { name: '..\\x' })).rejects.toThrow(/not a path/);
  });
});

describe('raster read and write', () => {
  it('returns a layer region as PNG with its transparency', async () => {
    const { run } = setup();
    const result = await run('raster_read', { layerId: 'ink', crop: { x: 0, y: 1, width: 2, height: 1 } });
    const content = result.content.find((c) => c.type === 'image') as { data: string };
    const out = decodePng(Uint8Array.from(atob(content.data), (c) => c.charCodeAt(0)));
    expect(Array.from(out.rgba)).toEqual([0, 0, 0, 0, 0, 0, 255, 255]);
    expect(result.structuredContent).toMatchObject({ x: 0, y: 1, width: 2, height: 1, empty: false });
  });

  it('reads the painted bounds by default, of a cel that is not shown too', async () => {
    const { run, raster } = setup();
    const result = await run('raster_read', { layerId: 'cel-b' });
    expect(result.structuredContent).toMatchObject({ x: 1, y: 1, width: 1, height: 1 });
    raster.readLayer.mockResolvedValue(null);
    expect((await run('raster_read', { layerId: 'ink' })).structuredContent).toMatchObject({ empty: true });
  });

  it('replaces a region, transparency included, as one change', async () => {
    const { run, raster, finishWrite } = setup();
    const patch = image(2, 1, [1, 2, 3, 4], [0, 0, 0, 0]);
    await run('raster_write', { expectedRevision: 'r', layerId: 'cel-b', x: 2, y: 3, data: png(patch) });
    expect(written(raster)).toEqual({ docId: 'doc-1', layerId: 'cel-b', rect: { x: 2, y: 3, width: 2, height: 1 }, rgba: Array.from(patch.rgba) });
    expect(finishWrite).toHaveBeenCalledOnce();
  });

  it('writes back exactly what it read, half transparent colours included', async () => {
    const { run, raster } = setup();
    const pixels = new Uint8ClampedArray([200, 100, 50, 3, 1, 2, 3, 128, 0, 0, 0, 0, 255, 255, 255, 254]);
    raster.readLayer.mockResolvedValue({ x: 0, y: 0, width: 4, height: 1, rgba: pixels.slice() });
    const read = await run('raster_read', { layerId: 'ink' });
    const { data } = read.content.find((c) => c.type === 'image') as { data: string };
    await run('raster_write', { expectedRevision: 'r', layerId: 'ink', x: 0, y: 0, data });
    expect(written(raster).rgba).toEqual(Array.from(pixels));
  });

  it('clears a region', async () => {
    const { run, raster } = setup();
    await run('raster_write', { expectedRevision: 'r', layerId: 'ink', x: 0, y: 0, clear: { width: 2, height: 1 } });
    expect(written(raster).rgba).toEqual(new Array(8).fill(0));
  });

  it('refuses protected layers and regions outside the canvas', async () => {
    const { run, raster } = setup();
    const write = (layerId: string, x = 0) => run('raster_write', { expectedRevision: 'r', layerId, x, y: 0, clear: { width: 1, height: 1 } });
    await expect(write('locked')).rejects.toThrow(/locked/);
    await expect(write('alpha')).rejects.toThrow(/transparency locked/);
    await expect(write('layer-bg')).rejects.toThrow(/Background/);
    await expect(write('folder')).rejects.toThrow(/raster/);
    await expect(write('ink', 4)).rejects.toThrow(/inside/);
    await expect(run('raster_write', { expectedRevision: 'r', layerId: 'ink', x: 0, y: 0 })).rejects.toThrow(/data or clear/);
    expect(raster.writeRect).not.toHaveBeenCalled();
  });
});

describe('import into a cel', () => {
  it('paints over the chosen cel without moving the playhead', async () => {
    const { run, raster, snapshot } = setup();
    await run('cel_import', { expectedRevision: 'r', frame: 8, data: png(image(1, 1, [255, 0, 0, 255])), x: 0, y: 1, fit: 'original' });
    expect(written(raster)).toMatchObject({ layerId: 'cel-b', rect: { x: 0, y: 1, width: 1, height: 1 }, rgba: [255, 0, 0, 255] });
    expect(snapshot.timeline!.currentFrame).toBe(0);
  });

  it('replace clears the rest of the drawing in the same step', async () => {
    const { run, raster } = setup();
    await run('cel_import', { expectedRevision: 'r', frame: 0, path: 'C:\\a.png', x: 0, y: 1, fit: 'original', mode: 'replace' });
    expect(written(raster)).toMatchObject({ layerId: 'cel-a', rect: { x: 0, y: 1, width: 2, height: 1 }, rgba: [255, 0, 0, 255, 0, 0, 0, 0] });
    expect(raster.writeRect).toHaveBeenCalledOnce();
  });

  it('needs a drawing at that frame, and the link for a path', async () => {
    const { run, snapshot } = setup();
    snapshot.timeline!.cels = { 6: 'cel-b' };
    await expect(run('cel_import', { expectedRevision: 'r', frame: 0, path: 'C:\\a.png' })).rejects.toThrow(/cel_create/);
    await expect(run('cel_import', { expectedRevision: 'r', frame: 6, path: 'C:\\a.png' }, false)).rejects.toThrow(/permanent/);
  });
});

describe('full previews', () => {
  const visibility = (raster: ReturnType<typeof setup>['raster']) => raster.render.mock.calls[0][1].visibility;

  it('renders the whole canvas at full size with alpha', async () => {
    const { run, raster } = setup();
    const result = await run('full_preview');
    expect(raster.render.mock.calls[0][1]).toMatchObject({ maxSize: 4, crop: null, visibility: { 'cel-a': true, 'cel-b': false } });
    const content = result.content.find((c) => c.type === 'image') as { data: string };
    expect(Array.from(decodePng(Uint8Array.from(atob(content.data), (c) => c.charCodeAt(0))).rgba)).toEqual([10, 20, 30, 40]);
  });

  it('previews another frame on every visible track without changing the playhead', async () => {
    const { run, raster, snapshot } = setup();
    snapshot.layers.push(layer('open'), layer('shut'), layer('guide'));
    snapshot.timeline!.tracks = [
      { id: 'mouth', name: 'Mouth', cels: { 0: 'open', 7: 'shut' } },
      { id: 'notes', name: 'Notes', cels: { 7: 'guide' }, hidden: true },
    ];
    await run('full_preview', { frame: 7 });
    expect(visibility(raster)).toEqual({ 'cel-a': false, 'cel-b': true, open: false, shut: true, guide: false });
    expect(snapshot.timeline!.currentFrame).toBe(0);
  });

  it('shows one layer alone inside its folder, and a cel that is not current', async () => {
    const { run, raster } = setup();
    await run('full_preview', { layerId: 'ink' });
    expect(visibility(raster)).toMatchObject({ other: false, 'cel-a': false, 'layer-bg': false });
    expect(visibility(raster)).not.toHaveProperty('folder');
    expect(visibility(raster)).not.toHaveProperty('ink');

    raster.render.mockClear();
    await run('full_preview', { layerId: 'cel-b' });
    expect(visibility(raster)).toMatchObject({ 'cel-b': true, 'cel-a': false, ink: false });
  });

  it('shows the own pixels of a layer the canvas would leave out: clipped, hidden or in a hidden folder', async () => {
    for (const [id, change] of [
      ['ink', { clipped: true }],
      ['ink', { visible: false }],
      ['folder', { visible: false }],
      ['folder', { clipped: true }],
    ] as const) {
      const { run, raster, snapshot } = setup();
      Object.assign(snapshot.layers.find((l) => l.id === id)!, change);
      const result = await run('full_preview', { layerId: 'ink' });
      const content = result.content.find((c) => c.type === 'image') as { data: string };
      const out = decodePng(Uint8Array.from(atob(content.data), (c) => c.charCodeAt(0)));
      // The blue pixel at (1, 1) that the layer holds, on transparency.
      expect([out.width, out.height, ...out.rgba.subarray(20, 24)]).toEqual([4, 4, 0, 0, 255, 255]);
      expect(raster.render).not.toHaveBeenCalled();
      expect(result.content.some((c) => c.type === 'text' && /own pixels/.test(c.text))).toBe(true);
    }
  });

  it('says why a hidden or clipped folder cannot be shown, and reads nothing while the pen is down', async () => {
    const hidden = setup();
    hidden.snapshot.layers.find((l) => l.id === 'folder')!.visible = false;
    await expect(hidden.run('full_preview', { layerId: 'folder' })).rejects.toThrow(/hidden.*layer_update/);

    const busy = setup();
    busy.snapshot.layers.find((l) => l.id === 'ink')!.clipped = true;
    busy.editor.busy = 'The artist is drawing.';
    await expect(busy.run('full_preview', { layerId: 'ink' })).rejects.toThrow(/artist is drawing/);
    expect(busy.raster.readLayer).not.toHaveBeenCalled();
  });

  it('can leave out the paper', async () => {
    const { run, raster } = setup();
    await run('full_preview', { paper: false });
    expect(visibility(raster)).toMatchObject({ 'layer-bg': false });
  });
});

describe('scan clean-up', () => {
  it('turns paper transparent on the layer in one change', async () => {
    const { run, raster } = setup();
    raster.readLayer.mockResolvedValue({ x: 0, y: 0, width: 2, height: 1, rgba: new Uint8ClampedArray([250, 250, 250, 255, 0, 0, 0, 255]) });
    await run('ink_extract', { expectedRevision: 'r', layerId: 'ink', method: 'global' });
    expect(written(raster)).toMatchObject({ rect: { x: 0, y: 0, width: 2, height: 1 }, rgba: [0, 0, 0, 0, 0, 0, 0, 255] });
  });

  it('keeps antialiased edges soft with the default settings, and paper clear', async () => {
    const { run, raster } = setup();
    // A black line on white: full ink in the middle, half and a quarter covered beside it.
    const width = 41;
    const greys = Array.from({ length: width }, (_, x) => (x === 10 ? 0 : x === 9 || x === 11 ? 128 : x === 12 ? 191 : 255));
    const rgba = new Uint8ClampedArray(greys.flatMap((v) => [v, v, v, 255]));
    raster.readLayer.mockResolvedValue({ x: 0, y: 0, width, height: 1, rgba });
    for (const method of ['adaptive', 'global']) {
      raster.writeRect.mockClear();
      raster.readLayer.mockResolvedValue({ x: 0, y: 0, width, height: 1, rgba: rgba.slice() });
      await run('ink_extract', { expectedRevision: 'r', layerId: 'ink', method });
      const out = written(raster).rgba;
      const at = (x: number) => out[x * 4 + 3];
      expect([at(0), at(10)]).toEqual([0, 255]);
      expect(at(11)).toBeGreaterThan(at(12));
      expect(at(11)).toBeLessThan(220);
      if (method === 'adaptive') expect(at(11)).toBeGreaterThan(100);
    }
  });

  it('says when the layer is empty', async () => {
    const { run, raster } = setup();
    raster.readLayer.mockResolvedValue(null);
    await expect(run('ink_extract', { expectedRevision: 'r', layerId: 'ink' })).rejects.toThrow(/nothing painted/);
  });
});

describe('late checks', () => {
  const patch = () => png(image(1, 1, [1, 2, 3, 4]));
  const write = { expectedRevision: 'r', layerId: 'ink', x: 0, y: 0 };

  it('writes nothing when the artist worked while the picture was prepared', async () => {
    const changes: Array<[(t: ReturnType<typeof setup>) => void, RegExp]> = [
      [(t) => t.editor.history++, /document changed/],
      [(t) => (t.editor.busy = 'The artist is drawing.'), /artist is drawing/],
      [(t) => (t.editor.revoked = true), /turned off/],
      [(t) => (t.snapshot.layers.find((l) => l.id === 'ink')!.locked = true), /locked/],
    ];
    for (const [change, message] of changes) {
      const test = setup();
      test.raster.decodePicture.mockImplementation(async (bytes) => {
        change(test);
        return decodePng(bytes);
      });
      await expect(test.run('raster_write', { ...write, data: patch() })).rejects.toThrow(message);
      expect(test.raster.writeRect).not.toHaveBeenCalled();
    }
  });

  it('checks again after reading the drawing it writes over', async () => {
    for (const name of ['cel_import', 'ink_extract']) {
      const test = setup();
      test.raster.readLayer.mockImplementation(async () => {
        test.editor.history++;
        return { x: 0, y: 0, width: 1, height: 1, rgba: new Uint8ClampedArray([0, 0, 0, 255]) };
      });
      const args = name === 'cel_import' ? { frame: 0, data: patch() } : { layerId: 'ink' };
      await expect(test.run(name, { expectedRevision: 'r', ...args })).rejects.toThrow(/document changed/);
      expect(test.raster.writeRect).not.toHaveBeenCalled();
    }
  });

  it('never reads a layer while the pen is down, which would end the stroke', async () => {
    const test = setup();
    test.editor.busy = 'The artist is drawing.';
    await expect(test.run('raster_read', { layerId: 'ink' })).rejects.toThrow(/artist is drawing/);
    await expect(test.run('ink_extract', { expectedRevision: 'r', layerId: 'ink' })).rejects.toThrow(/artist is drawing/);
    await expect(test.run('cel_import', { expectedRevision: 'r', frame: 0, data: patch() })).rejects.toThrow(/artist is drawing/);
    expect(test.raster.readLayer).not.toHaveBeenCalled();
  });

  it('shows no guide once access has ended', async () => {
    const test = setup();
    test.raster.decodePicture.mockImplementation(async (bytes) => {
      test.editor.revoked = true;
      return decodePng(bytes);
    });
    await expect(test.run('guide_set', { data: patch() })).rejects.toThrow(/turned off/);
    expect(useReferenceOverlayStore.getState().guides['doc-1']).toBeUndefined();
  });
});

describe('registration', () => {
  it('offers the new tools, on grants without the file ones', () => {
    const names = (access: 'document' | 'link') => buildMcpToolDefinitions(access).map((d) => d.name);
    const restore = ['checkpoint_create', 'checkpoint_list', 'checkpoint_restore'];
    const pixels = ['raster_read', 'raster_write', 'cel_import', 'ink_extract', 'full_preview', 'guide_set', 'guide_clear'];
    expect(names('link')).toEqual(expect.arrayContaining([...restore, ...pixels]));
    expect(names('document')).toEqual(expect.arrayContaining(pixels));
    expect(names('document').filter((n) => restore.includes(n))).toEqual([]);
  });
});

describe('tracing guide', () => {
  const data = png(image(2, 1, [255, 0, 0, 255], [0, 255, 0, 255]));

  it('is placed, moved and removed without touching the document', async () => {
    const { run, raster, finishWrite, files } = setup();
    await run('guide_set', { data, x: 1, y: 2, width: 4, opacity: 0.4 });
    expect(useReferenceOverlayStore.getState().guides['doc-1']).toMatchObject({ x: 1, y: 2, width: 4, height: 2, opacity: 0.4, visible: true });
    await run('guide_set', { x: 0, visible: false });
    expect(useReferenceOverlayStore.getState().guides['doc-1']).toMatchObject({ x: 0, y: 2, width: 4, visible: false });
    await run('guide_clear');
    expect(useReferenceOverlayStore.getState().guides['doc-1']).toBeUndefined();
    expect(raster.writeRect).not.toHaveBeenCalled();
    expect(finishWrite).not.toHaveBeenCalled();
    expect(files.saveCopy).not.toHaveBeenCalled();
  });

  it('needs a picture first', async () => {
    const { run } = setup();
    await expect(run('guide_set', { x: 1 })).rejects.toThrow(/path or data/);
  });

  it('appears in a preview only when asked', async () => {
    const { run, raster } = setup();
    raster.render.mockResolvedValue(image(4, 4, ...new Array(16).fill([0, 0, 0, 0])));
    await run('guide_set', { data, x: 0, y: 0, width: 4, height: 4, opacity: 1 });
    const shown = async (args: Record<string, unknown>) => {
      const result = await run('full_preview', args);
      const content = result.content.find((c) => c.type === 'image') as { data: string };
      return Array.from(decodePng(Uint8Array.from(atob(content.data), (c) => c.charCodeAt(0))).rgba.subarray(0, 4));
    };
    expect(await shown({})).toEqual([0, 0, 0, 0]);
    expect(await shown({ guide: true })).toEqual([255, 0, 0, 255]);
  });
});
