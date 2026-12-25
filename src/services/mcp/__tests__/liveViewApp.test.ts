import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { textResult, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpToolKit';
import {
  colorView,
  documentView,
  exportView,
  frameSelectView,
  guideView,
  layerSelectView,
  scene3dView,
  studio3dView,
} from '../liveView/app';
import type { LiveViewCall, LiveViewer } from '../liveView/types';

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null, ...extra }) as LayerItem;

const hold = (id: string, from: number, count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [from + i, id]));

const animation = (extra: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  fps: 12,
  totalFrames: 12,
  currentFrame: 4,
  cels: { ...hold('a', 0, 4), ...hold('b', 4, 3) },
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
  isPlaying: false,
  ...extra,
});

const solid = (width: number, height: number, pixel: number[]) => {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set(pixel, i);
  return { width, height, rgba };
};

/** A picture of at most `maxSize`, at 4:3, one colour everywhere but its first pixel. */
const picture = (maxSize: number, color: number[]) => {
  const image = solid(maxSize, Math.round(maxSize * 0.75), color);
  image.rgba.set([1, 2, 3, 255], 0);
  return image;
};

function editor(snap: Partial<McpEditorSnapshot> = {}) {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 800, height: 600, colorMode: 'color',
    layers: [layer('a'), layer('b'), layer('folder', { type: 'folder' }), layer('in', { parentId: 'folder' })],
    activeLayerId: 'a', timeline: null, ...snap,
  };
  const scene = {
    state: vi.fn(() => ({ open: true, view: {}, model: { kind: 'primitive' }, look: { opacity: 1 } })),
    capture: vi.fn(async (_d: string, width: number, height: number) => new Uint8ClampedArray(solid(width, height, [0, 0, 250, 255]).rgba)),
    studioState: vi.fn(() => ({ panelOpen: true })),
    studioCapture: vi.fn(async (_d: string, maxSize: number) => picture(maxSize, [9, 9, 9, 255])),
  };
  const groups = {
    storyboard: { renderLayers: vi.fn(async (_d: string, _ids: string[], maxSize: number) => picture(maxSize, [0, 0, 0, 255])) },
    scene3d: scene,
    raster: {
      render: vi.fn(async (_d: string, view: { maxSize: number }) => picture(view.maxSize, [100, 100, 100, 255])),
      decodePicture: vi.fn(async (_bytes: Uint8Array, _fit: string, canvas: { width: number }) => picture(canvas.width, [50, 60, 70, 255])),
    },
    files: { readImage: vi.fn(async (_path: string) => new Uint8Array([1])) },
  };
  const adapter = {
    getActiveDocId: () => snapshot.docId,
    getSnapshot: () => snapshot,
    renderPreview: vi.fn(async (_d: string, maxSize: number, view?: { frame?: number; crop?: { width: number; height: number } }) => ({
      ...(view?.crop ? solid(view.crop.width, view.crop.height, [200, 0, 0, 255]) : picture(maxSize, [255, 255, 255, 255])),
      frame: view?.frame ?? snapshot.timeline?.currentFrame ?? null,
    })),
    getColors: () => ({
      foreground: '#AA3311', background: '#FFFFFF', recent: [],
      palettes: [{ id: 'p1', name: 'Skin', active: true, colors: [{ color: '#102030', name: 'Light' }, { color: '#405060' }] }],
    }),
    setTimeline: vi.fn(),
    selectFrame: vi.fn(),
    selectLayer: vi.fn(),
    groups,
  } as unknown as McpEditorAdapter;
  return { adapter, snapshot, groups, renderPreview: adapter.renderPreview as ReturnType<typeof vi.fn> };
}

async function run(
  fake: ReturnType<typeof editor>,
  viewer: LiveViewer,
  tool: string,
  args: Record<string, unknown> = {},
  { result = {}, options = {} as LiveViewCall['options'], look = 'auto' as 'auto' | 'wide', docId = 'doc-1' } = {}
) {
  const finish = await viewer({
    ctx: { sessionId: 's', requestId: 'r', docId }, tool, args, adapter: fake.adapter, options, before: fake.snapshot, look,
  });
  const view = await finish(textResult('done', result));
  expect(fake.adapter.setTimeline).not.toHaveBeenCalled();
  expect(fake.adapter.selectFrame).not.toHaveBeenCalled();
  expect(fake.adapter.selectLayer).not.toHaveBeenCalled();
  return view;
}

const rgbAt = (image: { width: number; rgba: Uint8Array | Uint8ClampedArray }, x: number, y: number) =>
  [...image.rgba.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];

afterEach(() => useReferenceOverlayStore.getState().clear('doc-1'));

describe('frameSelectView', () => {
  it('shows the frame under the playhead with its hold on every track', async () => {
    const fake = editor({ timeline: animation({ tracks: [{ id: 'track-2', name: 'Mouth', cels: {} }] }) });
    const view = await run(fake, frameSelectView, 'frame_select', { frame: 4 });
    expect(view!.image!.width).toBe(512);
    expect(fake.renderPreview).toHaveBeenCalledWith('doc-1', 512, { frame: 4 });
    expect(view!.text).toContain('Frame 4 (5 in the timeline).');
    expect(view!.text).toContain('"Track 1" holds 3 frames (4-6)');
    expect(view!.text).toContain('"Mouth" has nothing drawn');
  });

  it('shows the whole frame at 768 when asked wide', async () => {
    const view = await run(editor(), frameSelectView, 'frame_select', {}, { look: 'wide' });
    expect(view!.image!.width).toBe(768);
  });
});

describe('layerSelectView', () => {
  it('puts the frame and the layer alone side by side', async () => {
    const fake = editor();
    const view = await run(fake, layerSelectView, 'layer_select', { layerId: 'folder' });
    expect(view!.image!.width).toBeLessThanOrEqual(512);
    expect(view!.image!.width).toBeGreaterThan(view!.image!.height);
    expect(fake.groups.storyboard.renderLayers.mock.calls[0][1]).toEqual(['folder', 'in']);
    expect(view!.text).toContain('Right: "folder" alone');
  });

  it('leaves out the layers the artist hid inside a folder', async () => {
    const fake = editor();
    fake.snapshot.layers.push(layer('off', { parentId: 'folder', visible: false }));
    await run(fake, layerSelectView, 'layer_select', { layerId: 'folder' });
    expect(fake.groups.storyboard.renderLayers.mock.calls[0][1]).toEqual(['folder', 'in']);
  });

  it('says when the layer has nothing painted', async () => {
    const fake = editor();
    fake.groups.storyboard.renderLayers.mockResolvedValue(solid(4, 3, [0, 0, 0, 0]));
    const view = await run(fake, layerSelectView, 'layer_select', { layerId: 'b' });
    expect(view!.text).toContain('"b" has nothing painted');
  });
});

describe('scene3dView', () => {
  it('lays the 3D view over the drawing', async () => {
    const view = await run(editor(), scene3dView, 'scene3d_set');
    expect(rgbAt(view!.image!, 5, 5)).toEqual([0, 0, 250]);
    expect(view!.text).toContain('3D view');
  });

  it('shows the canvas without it once closed', async () => {
    const fake = editor();
    fake.groups.scene3d.state.mockReturnValue({ open: false, view: null, model: { kind: 'none' }, look: { opacity: 1 } } as never);
    const view = await run(fake, scene3dView, 'scene3d_open', { action: 'close' });
    expect(rgbAt(view!.image!, 5, 5)).toEqual([255, 255, 255]);
    expect(view!.text).toContain('closed');
    expect(fake.groups.scene3d.capture).not.toHaveBeenCalled();
  });
});

describe('studio3dView', () => {
  it('shows the studio picture, or says how to open the panel', async () => {
    const fake = editor();
    expect((await run(fake, studio3dView, 'studio3d_set'))!.image!.width).toBe(512);
    fake.groups.scene3d.studioState.mockReturnValue({ panelOpen: false });
    const closed = await run(fake, studio3dView, 'studio3d_set');
    expect(closed!.image).toBeNull();
    expect(closed!.text).toContain('openPanel');
  });
});

describe('guideView', () => {
  const guide = (fromReferences?: boolean) =>
    useReferenceOverlayStore.getState().set('doc-1', {
      image: solid(2, 2, [0, 200, 0, 255]), x: 0, y: 0, width: 800, height: 600, opacity: 1, visible: true, fromReferences,
    } as never);

  it('shows the canvas with the guide, and without it once cleared', async () => {
    const fake = editor({ timeline: animation() });
    guide();
    const set = await run(fake, guideView, 'guide_set');
    expect(rgbAt(set!.image!, 5, 5)).toEqual([0, 200, 0]);
    expect(fake.groups.raster.render).toHaveBeenCalledWith('doc-1', { maxSize: 512, crop: null, visibility: { a: false, b: true } });
    useReferenceOverlayStore.getState().clear('doc-1');
    const cleared = await run(fake, guideView, 'guide_clear');
    expect(rgbAt(cleared!.image!, 5, 5)).toEqual([100, 100, 100]);
    expect(cleared!.text).toContain('no tracing guide');
  });

  it('keeps a guide made from a reference to artists who share references', async () => {
    guide(true);
    const hidden = await run(editor(), guideView, 'guide_set');
    expect(rgbAt(hidden!.image!, 5, 5)).toEqual([100, 100, 100]);
    expect(hidden!.text).toContain('reference');
    const shared = await run(editor(), guideView, 'guide_set', {}, { options: { references: true } });
    expect(rgbAt(shared!.image!, 5, 5)).toEqual([0, 200, 0]);
  });
});

describe('documentView', () => {
  it('shows the document the call ended on', async () => {
    const fake = editor({ docId: 'doc-2' });
    const view = await run(fake, documentView, 'document_open', {}, { docId: 'doc-1' });
    expect(fake.renderPreview).toHaveBeenCalledWith('doc-2', 512, {});
    expect(view!.image!.width).toBe(512);
  });

  it('shows a blank canvas small', async () => {
    const fake = editor();
    fake.renderPreview.mockResolvedValue({ ...solid(512, 384, [255, 255, 255, 255]), frame: null });
    const view = await run(fake, documentView, 'canvas_new');
    expect(view!.image!.width).toBe(256);
    expect(view!.text).toContain('blank');
  });
});

describe('colorView', () => {
  it('shows foreground and background swatches with their hex values', async () => {
    const view = await run(editor(), colorView, 'color_set', { foreground: '#AA3311' });
    expect(rgbAt(view!.image!, 8, 8)).toEqual([0xaa, 0x33, 0x11]);
    expect(view!.text).toContain('#AA3311');
    expect(view!.text).toContain('#FFFFFF');
  });

  it('shows the whole new palette in order with names', async () => {
    const view = await run(editor(), colorView, 'palette_create', {}, { result: { paletteId: 'p1', name: 'Skin' } });
    expect(rgbAt(view!.image!, 8, 8)).toEqual([0x10, 0x20, 0x30]);
    expect(view!.text).toContain('1 Light #102030, 2 #405060');
  });

  it('shows the picked colour beside the area around the point', async () => {
    const fake = editor();
    const view = await run(fake, colorView, 'color_pick', { x: 2, y: 300 }, { result: { color: '#123456', opacity: 1 } });
    expect(fake.renderPreview).toHaveBeenCalledWith('doc-1', 64, { crop: { x: 0, y: 268, width: 64, height: 64 } });
    expect(rgbAt(view!.image!, 8, 8)).toEqual([0x12, 0x34, 0x56]);
    expect(rgbAt(view!.image!, view!.image!.width - 12, 12)).toEqual([200, 0, 0]);
    expect(view!.text).toContain('#123456');
  });
});

describe('exportView', () => {
  it('shows the picture read back from the written file', async () => {
    const fake = editor();
    const view = await run(fake, exportView, 'image_export', {}, {
      result: { path: 'C:/out/a.png', width: 800, height: 600, bytes: 9 },
    });
    expect(fake.groups.files.readImage).toHaveBeenCalledWith('C:/out/a.png');
    expect(rgbAt(view!.image!, 5, 5)).toEqual([50, 60, 70]);
    expect(view!.text).toContain('from the file');
    expect(fake.renderPreview).not.toHaveBeenCalled();
  });

  it('reads up to six frames of a PNG sequence back from its folder', async () => {
    const fake = editor({ timeline: animation() });
    const view = await run(fake, exportView, 'animation_export', { format: 'png_sequence' }, {
      result: { status: 'done', format: 'png_sequence', path: 'C:/out/walk', done: 12, total: 12, width: 800, height: 600 },
    });
    const read = fake.groups.files.readImage.mock.calls.map(([path]) => path);
    expect(read).toHaveLength(6);
    expect(read[0]).toBe('C:/out/walk/frame_0001.png');
    expect(read[5]).toBe('C:/out/walk/frame_0012.png');
    expect(view!.text).toContain('from the file');
    expect(view!.image).not.toBeNull();
  });

  it('renders a movie from the canvas and says so', async () => {
    const fake = editor({ timeline: animation() });
    const view = await run(fake, exportView, 'export_status', {}, {
      result: { status: 'done', format: 'mp4', path: 'C:/out/a.mp4', done: 12, total: 12, width: 800, height: 600 },
    });
    expect(fake.renderPreview.mock.calls).toHaveLength(6);
    expect(view!.text).toContain('from the canvas, not read back from the file');
    expect(view!.meta.frames).toEqual([0, 2, 4, 7, 9, 11]);
  });

  it('only says an export is still running', async () => {
    const fake = editor({ timeline: animation() });
    const view = await run(fake, exportView, 'animation_export', {}, {
      result: { status: 'running', format: 'gif', done: 1, total: 12 },
    });
    expect(view!.image).toBeNull();
    expect(view!.text).toContain('still running');
    expect(fake.renderPreview).not.toHaveBeenCalled();
  });

  it('has nothing to show when no export has run', async () => {
    expect(await run(editor(), exportView, 'export_status', {}, { result: { status: 'none' } })).toBeNull();
  });
});

describe('access', () => {
  it('takes no picture once access is turned off', async () => {
    const options = { isRevoked: () => true };
    for (const viewer of [frameSelectView, layerSelectView, scene3dView, studio3dView, guideView, documentView, colorView, exportView]) {
      const fake = editor();
      expect(await run(fake, viewer, 'layer_select', { layerId: 'a' }, { options, result: { path: 'x', status: 'done' } })).toBeNull();
      expect(fake.renderPreview).not.toHaveBeenCalled();
      expect(fake.groups.files.readImage).not.toHaveBeenCalled();
    }
  });
});
