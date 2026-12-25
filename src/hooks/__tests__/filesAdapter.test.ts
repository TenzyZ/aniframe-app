import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import type { AnimationTimeline, LayerItem } from '../../types/editor';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: (frame: number) => void = () => {};
  },
}));
const native = vi.hoisted(() => ({
  exportNativeDocumentImage: vi.fn(async () => new Uint8Array([9])),
  importNativeImageLayer: vi.fn(),
  readNativeLayerBoundsRgba: vi.fn(),
  readNativeLayerMaskRgba: vi.fn(),
  syncNativeDocumentMeta: vi.fn(async () => {}),
}));
const anim = vi.hoisted(() => ({
  pngFrame: vi.fn(async () => new Uint8Array([1, 2])),
  exportAnimationToGif: vi.fn(),
}));
const recent = vi.hoisted(() => ({ loadRecentDocuments: vi.fn() }));
const save = vi.hoisted(() => ({ serializeDocument: vi.fn(async () => ({ rawBytes: new Uint8Array([8, 8]) })) }));

vi.mock('@tauri-apps/api/core', () => tauri);
vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/nativeEngineBridge')>()),
  ...native,
  fromNativeLayerNodeMeta: (meta: { id: string }) => ({ ...meta, type: 'raster' }),
}));
vi.mock('../../utils/animationEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/animationEngine')>()),
  ...anim,
}));
vi.mock('../../utils/recentDocumentsManager', () => recent);
vi.mock('../../utils/saveManager/fileActions', () => save);
vi.mock('../../utils/timelapseEngine', () => ({ globalTimelapseManager: { getRecoveryMetadata: () => null } }));
vi.mock('../../utils/artworkTimeTracker', () => ({ artworkTimeTracker: { flush: vi.fn(), getWorkTimeMs: () => 42 } }));

import { ToolError } from '../../services/mcp/mcpToolKit';
import { useDocumentStore } from '../../stores';
import { decodePng } from '../../utils/pixelPatch';
import { createAdapterKit, type McpEditorBridgeProps } from '../mcp/adapterKit';
import { createFilesAdapter } from '../mcp/filesAdapter';
import { getAgentExportBusy, useAgentExportStore } from '../../services/mcp/agentExport';

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, parentId: null, ...extra }) as LayerItem;

const tl: AnimationTimeline = {
  fps: 12,
  totalFrames: 4,
  currentFrame: 0,
  cels: { 0: 'a', 2: 'b' },
  onionSkin: { enabled: false, prevFrames: 0, nextFrames: 0, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
  isPlaying: false,
  loop: true,
};

const RECENT = {
  id: 'doc-old', title: 'Old.ink', path: 'C:\\art\\Old.ink', size: 10, lastOpened: 0, isStarred: false,
};

function setup() {
  const layersRef = {
    current: [layer('folder', { type: 'folder' }), layer('in', { parentId: 'folder' }), layer('a'), layer('b'), layer('layer-bg')],
  } as MutableRefObject<LayerItem[]>;
  const props = {
    layersRef,
    layersSessionId: 'doc-1',
    activeLayerId: 'a',
    handlersTimeline: tl,
    setLayers: vi.fn(),
    setActiveLayerId: vi.fn(),
    handleSelectDocument: vi.fn(async (id: string) => show(id)),
    handleProcessFile: vi.fn(async (_file: File, options: { docId: string }) => show(options.docId)),
  } as unknown as McpEditorBridgeProps;
  const ref = { current: props } as MutableRefObject<McpEditorBridgeProps>;
  function show(docId: string) {
    useDocumentStore.setState({ activeDocumentId: docId });
    ref.current = { ...ref.current, layersSessionId: docId };
  }
  return { adapter: createFilesAdapter(createAdapterKit(ref)), props, layersRef };
}

/** The writes the adapter asked `agent_files.rs` for. */
const writes = () =>
  tauri.invoke.mock.calls.filter(([command]) => command === 'agent_write_file').map(([, bytes, o]) => ({ bytes, ...o.headers }));

function commands(results: Record<string, unknown> = {}) {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command in results) return results[command];
    if (command === 'agent_write_file') return { path: 'C:\\Docs\\Aniframe\\x', bytes: 3 };
    if (command === 'agent_list_projects') return [{ name: 'Hero.ink', size: 12, modified: 0 }];
    if (command === 'agent_export_begin') return { name: 'Doc', path: 'C:\\Docs\\Aniframe\\Doc' };
    if (command === 'agent_project_path') return 'C:\\Docs\\Aniframe\\Hero.ink';
    return { path: 'C:\\Docs\\Aniframe\\x', bytes: 3 };
  });
}

/** The frozen copy the last export was told to render from. */
const exportId = () => {
  const begun = tauri.invoke.mock.calls.filter(([command]) => command === 'agent_export_begin');
  return (begun[begun.length - 1][1] as { exportId: string }).exportId;
};
const ended = () => tauri.invoke.mock.calls.filter(([command]) => command === 'agent_export_end').map(([, args]) => args);

describe('files adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    commands();
    recent.loadRecentDocuments.mockResolvedValue([RECENT, { ...RECENT, id: 'gone', path: 'Aniframe\\Never saved' }]);
    useDocumentStore.setState({
      activeDocumentId: 'doc-1',
      documents: [{ id: 'doc-1', name: 'Doc', animation: tl, isDirty: true, dimensions: { width: 640, height: 480 } } as never],
      dimensions: { width: 640, height: 480 } as never,
      colorMode: 'color',
      animationTimeline: tl,
    });
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 320, height: 120, close: vi.fn() })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useDocumentStore.setState({ activeDocumentId: null, documents: [], animationTimeline: null });
  });

  it('lists tabs, the recent documents that have a file and the projects', async () => {
    const list = await setup().adapter.listDocuments();
    expect(list.tabs).toEqual([
      { id: 'doc-1', name: 'Doc', width: 640, height: 480, mode: 'animation', unsaved: true, active: true },
    ]);
    expect(list.recent).toEqual([{ id: 'doc-old', name: 'Old.ink', lastOpened: '1970-01-01T00:00:00.000Z' }]);
    expect(list.folder).toEqual([{ file: 'Hero.ink', bytes: 12, modified: '1970-01-01T00:00:00.000Z' }]);
  });

  it('opens a recent document through the app, without its error dialogs', async () => {
    const { adapter, props } = setup();
    expect(await adapter.openDocument({ id: 'doc-old' })).toBe('doc-old');
    expect(props.handleProcessFile).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Old.ink', size: 0 }),
      expect.objectContaining({ sourcePath: 'C:\\art\\Old.ink', docId: 'doc-old', rethrowOnError: true })
    );
  });

  it('opens a project from the folder, or switches to the tab that already has it', async () => {
    const { adapter, props } = setup();
    const opened = await adapter.openDocument({ file: 'Hero.ink' });
    expect(tauri.invoke).toHaveBeenCalledWith('agent_project_path', { name: 'Hero.ink' });
    expect(opened).toMatch(/^doc-agent-/);
    useDocumentStore.setState({
      documents: [{ id: 'doc-1', name: 'Doc', sourcePath: 'C:\\Docs\\Aniframe\\Hero.ink' } as never],
    });
    expect(await adapter.openDocument({ file: 'Hero.ink' })).toBe('doc-1');
    expect(props.handleSelectDocument).toHaveBeenCalledWith('doc-1');
    expect(props.handleProcessFile).toHaveBeenCalledTimes(1);
  });

  it('does not say why a document did not open', async () => {
    const { adapter, props } = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(props.handleProcessFile).mockRejectedValueOnce(new Error('Failed to read C:\\Users\\x\\secret'));
    await expect(adapter.openDocument({ id: 'doc-old' })).rejects.toThrow(/^That document could not be opened/);
    await expect(adapter.openDocument({ id: 'nowhere' })).rejects.toThrow(/document_list/);
  });

  it('saves a copy as .ink without touching the tab', async () => {
    const { adapter } = setup();
    await adapter.saveCopy('doc-1', 'ink', 'Back/up: 1');
    expect(native.syncNativeDocumentMeta).toHaveBeenCalledWith('doc-1', expect.objectContaining({ name: 'Doc', workTimeMs: 42 }));
    expect(tauri.invoke).toHaveBeenCalledWith('agent_save_ink', { docId: 'doc-1', name: 'up 1' });
    expect(useDocumentStore.getState().documents[0]).toMatchObject({ name: 'Doc', isDirty: true });
    expect(useDocumentStore.getState().documents[0].savedFileInfo).toBeUndefined();
  });

  it('passes on why a file was refused', async () => {
    const { adapter } = setup();
    tauri.invoke.mockRejectedValue('That is not a usable file name. Choose a short plain name.');
    const refused = await adapter.saveCopy('doc-1', 'ink', 'CON').catch((err) => err);
    expect(refused).toBeInstanceOf(ToolError);
    expect(refused.message).toBe('That is not a usable file name. Choose a short plain name.');
  });

  it('saves a .psd copy through the export code', async () => {
    await setup().adapter.saveCopy('doc-1', 'psd');
    expect(save.serializeDocument).toHaveBeenCalledWith(expect.objectContaining({ name: 'Doc', tabId: 'doc-1' }), '.psd');
    expect(writes()).toEqual([{ bytes: new Uint8Array([8, 8]), 'x-name': 'Doc', 'x-ext': 'psd' }]);
  });

  it('places a picture below a folder as one step, and keeps an unscaled PNG as it is', async () => {
    const { adapter, props, layersRef } = setup();
    native.importNativeImageLayer.mockImplementation(async ({ layerId }) => ({ layers: [{ id: layerId }] }));
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const placed = await adapter.importImage('doc-1', {
      bytes: png, name: 'Ref', fit: 'original', opacity: 0.4, belowLayerId: 'folder',
    });
    expect(placed).toMatchObject({ x: 160, y: 180, width: 320, height: 120 });
    expect(native.importNativeImageLayer).toHaveBeenCalledWith({
      docId: 'doc-1', layerId: placed.layerId, name: 'Ref', bytes: png, offsetX: 160, offsetY: 180,
      insertIndex: 2, parentId: null, opacity: 0.4, recordHistory: true,
    });
    expect(layersRef.current.map((l) => l.id)).toEqual(['folder', 'in', placed.layerId, 'a', 'b', 'layer-bg']);
    expect(props.setActiveLayerId).toHaveBeenCalledWith(placed.layerId);
  });

  it('scales to cover the canvas', async () => {
    const { adapter } = setup();
    native.importNativeImageLayer.mockImplementation(async ({ layerId }) => ({ layers: [{ id: layerId }] }));
    const drawImage = vi.fn();
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage }),
      toBlob: (done: (blob: unknown) => void) => done({ arrayBuffer: async () => new ArrayBuffer(4) }),
    };
    vi.stubGlobal('document', { createElement: () => canvas });
    const placed = await adapter.importImage('doc-1', {
      bytes: new Uint8Array([0xff, 0xd8]), name: 'Sky', fit: 'cover', belowLayerId: null,
    });
    expect(placed).toMatchObject({ width: 1280, height: 480, x: -320, y: 0 });
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1280, 480);
    expect(native.importNativeImageLayer).toHaveBeenCalledWith(expect.objectContaining({ insertIndex: 0, parentId: null }));
  });

  it('closes the picture and adds no layer when the import fails', async () => {
    const { adapter, props } = setup();
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 10, height: 10, close })));
    native.importNativeImageLayer.mockResolvedValue(null);
    const request = { bytes: new Uint8Array([0x89, 0x50]), name: 'Ref', fit: 'original' as const, belowLayerId: null };
    await expect(adapter.importImage('doc-1', request)).rejects.toThrow(/could not be imported/);
    expect(close).toHaveBeenCalled();
    expect(props.setLayers).not.toHaveBeenCalled();
  });

  it('asks again after resampling, right before the layer is added', async () => {
    const { adapter, props } = setup();
    const order: string[] = [];
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => order.push('resample') }),
        toBlob: (done: (blob: unknown) => void) => done({ arrayBuffer: async () => new ArrayBuffer(4) }),
      }),
    });
    const request = {
      bytes: new Uint8Array([0xff, 0xd8]), name: 'Sky', fit: 'cover' as const, belowLayerId: null,
      beforeCommit: async () => {
        order.push('check');
        throw new ToolError('The artist is drawing.');
      },
    };
    await expect(adapter.importImage('doc-1', request)).rejects.toThrow(/artist is drawing/);
    expect(order).toEqual(['resample', 'check']);
    expect(native.importNativeImageLayer).not.toHaveBeenCalled();
    expect(props.setLayers).not.toHaveBeenCalled();
  });

  it('opens a restore point as a new copy with no file of its own, every time', async () => {
    const { adapter, props } = setup();
    const path = 'C:\\Docs\\Aniframe\\checkpoint - before ink.ink';
    commands({ agent_project_path: path, read_file_binary: new Uint8Array([5, 6]).buffer });
    // The artist opened the restore point itself and is editing it.
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', sourcePath: path } as never] });
    const first = await adapter.openDocument({ file: 'checkpoint - before ink.ink' });
    const second = await adapter.openDocument({ file: 'checkpoint - before ink.ink' });
    expect(first).not.toBe(second);
    expect(props.handleSelectDocument).not.toHaveBeenCalled();
    const [file, options] = vi.mocked(props.handleProcessFile).mock.calls[1];
    expect([file.name, file.size]).toEqual(['before ink.ink', 2]);
    expect(options).toMatchObject({ sourcePath: '', docId: second, rethrowOnError: true });
  });

  it('asks again before opening, after the file was read', async () => {
    const { adapter, props } = setup();
    commands({
      agent_project_path: 'C:\\Docs\\Aniframe\\checkpoint - a.ink',
      read_file_binary: new Uint8Array([5]).buffer,
    });
    const refuse = async () => {
      expect(tauri.invoke).toHaveBeenCalledWith('read_file_binary', expect.anything());
      throw new ToolError('The artist is drawing.');
    };
    await expect(adapter.openDocument({ file: 'checkpoint - a.ink' }, refuse)).rejects.toThrow(/artist is drawing/);
    expect(props.handleProcessFile).not.toHaveBeenCalled();
  });

  it('lists restore points apart from the newest projects', async () => {
    const newer = Array.from({ length: 60 }, (_, i) => ({ name: `P${i}.ink`, size: 1, modified: 1000 - i }));
    commands({ agent_list_projects: [...newer, { name: 'checkpoint - old pose.ink', size: 7, modified: 0 }] });
    const { adapter } = setup();
    expect(await adapter.listRestorePoints()).toEqual([
      { name: 'old pose', file: 'checkpoint - old pose.ink', saved: '1970-01-01T00:00:00.000Z' },
    ]);
    const { folder } = await adapter.listDocuments();
    expect(folder).toHaveLength(50);
    expect(folder.some((p) => p.file.startsWith('checkpoint - '))).toBe(false);
  });

  it('exports one layer alone without the other layers or cels', async () => {
    const out = await setup().adapter.exportImage('doc-1', {
      format: 'jpeg', layerId: 'in', transparent: false, scale: 0.5, crop: null,
    });
    expect(native.exportNativeDocumentImage).toHaveBeenCalledWith({
      docId: 'doc-1',
      format: 'jpeg',
      options: {
        fillWhiteBackground: true,
        celVisibilityOverrides: { a: false, b: false, 'layer-bg': false },
        maxDim: 320,
      },
    });
    expect(writes()).toEqual([expect.objectContaining({ 'x-name': 'Doc', 'x-ext': 'jpg' })]);
    expect(out).toMatchObject({ width: 320, height: 120, bytes: 3 });
  });

  it('shows a clipped layer exported alone with its own pixels', async () => {
    useDocumentStore.setState({ dimensions: { width: 2, height: 2 } as never });
    const { adapter, layersRef } = setup();
    layersRef.current = [layer('shade', { clipped: true, opacity: 0.5 }), layer('a')];
    // One opaque red pixel at the bottom right, partly off the canvas.
    native.readNativeLayerBoundsRgba.mockResolvedValueOnce({
      x: 1, y: 1, width: 2, height: 1, rgba: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]),
    });
    await adapter.exportImage('doc-1', { format: 'png', layerId: 'shade', transparent: true, scale: 1, crop: null });

    expect(native.exportNativeDocumentImage).not.toHaveBeenCalled();
    const [, bytes] = tauri.invoke.mock.calls.find(([command]) => command === 'agent_write_file')!;
    const picture = decodePng(bytes as Uint8Array);
    expect([picture.width, picture.height]).toEqual([2, 2]);
    expect([...picture.rgba.slice(12, 16)]).toEqual([255, 0, 0, 128]);
    expect([...picture.rgba.slice(0, 4)]).toEqual([0, 0, 0, 0]);
  });

  it('exports a frame without the Background paper when asked to', async () => {
    await setup().adapter.exportImage('doc-1', {
      format: 'png', name: 'Pose', frame: 2, layerId: null, transparent: true, scale: 1, crop: null,
    });
    expect(native.exportNativeDocumentImage).toHaveBeenCalledWith(
      expect.objectContaining({
        options: { fillWhiteBackground: false, celVisibilityOverrides: { a: false, b: true, 'layer-bg': false } },
      })
    );
  });

  it('writes one numbered PNG per drawing into a new folder', async () => {
    const { adapter } = setup();
    await adapter.startExport('doc-1', { format: 'png_sequence', transparent: true, perDrawing: true });
    expect(await adapter.exportStatus(1000)).toMatchObject({
      status: 'done', done: 2, total: 2, path: 'C:\\Docs\\Aniframe\\Doc', bytes: 6, width: 640, height: 480,
    });
    expect(anim.pngFrame.mock.calls.map((c) => (c as unknown[]).slice(1))).toEqual([
      [0, exportId(), undefined, ['layer-bg']],
      [2, exportId(), undefined, ['layer-bg']],
    ]);
    expect(writes().map((w) => [w['x-folder'], w['x-name']])).toEqual([['Doc', 'frame_0001'], ['Doc', 'frame_0002']]);
  });

  it('exports one picture per distinct combination of drawings across the tracks', async () => {
    const { adapter, layersRef } = setup();
    layersRef.current = [layer('m'), layer('o'), ...layersRef.current];
    // The held drawing "a" with the mouth changing under it: a+m, a+o, a+m again, then "b" alone.
    const animated = { ...tl, cels: { 0: 'a', 1: 'a', 2: 'a', 3: 'b' }, tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'm', 1: 'o', 2: 'm' } }] };
    useDocumentStore.setState((s) => ({ animationTimeline: animated, documents: s.documents.map((d) => ({ ...d, animation: animated })) }));
    await adapter.startExport('doc-1', { format: 'png_sequence', transparent: false, perDrawing: true });
    expect(await adapter.exportStatus(1000)).toMatchObject({ status: 'done', done: 3, total: 3 });
    expect(anim.pngFrame.mock.calls.map((c) => (c as unknown[])[1])).toEqual([0, 1, 3]);
  });

  it('encodes a movie natively, and only with FFmpeg', async () => {
    const { adapter } = setup();
    commands({ timelapse_check_ffmpeg: false });
    const request = { format: 'mp4' as const, transparent: false, perDrawing: false };
    await expect(adapter.startExport('doc-1', request)).rejects.toThrow(/png_sequence or gif/);
    expect(await adapter.exportStatus(0)).toBeNull();
    commands({ timelapse_check_ffmpeg: true });
    await adapter.startExport('doc-1', request);
    expect(await adapter.exportStatus(1000)).toMatchObject({ status: 'done', total: 4 });
    expect(tauri.invoke).toHaveBeenCalledWith(
      'agent_export_video',
      expect.objectContaining({
        docId: exportId(),
        name: 'Doc',
        video: {
          format: 'mp4', width: 640, height: 480, fps: 12, sourceFps: 12,
          cels: [['a'], [], ['b'], []], drawings: ['a', 'b'],
        },
      })
    );
  });

  it('runs one export at a time and reports a failure', async () => {
    const { adapter } = setup();
    let fail = (_reason: Error) => {};
    anim.exportAnimationToGif.mockReturnValue(new Promise((_resolve, reject) => {
      fail = reject;
    }));
    const request = { format: 'gif' as const, transparent: false, perDrawing: false };
    await adapter.startExport('doc-1', request);
    expect(await adapter.exportStatus(0)).toMatchObject({ status: 'running', done: 0, total: 4 });
    await expect(adapter.startExport('doc-1', request)).rejects.toThrow(/already running/);
    await expect(adapter.openDocument({ id: 'doc-old' })).rejects.toThrow(/export is running/);
    fail(new Error('Could not render animation frame.'));
    expect(await adapter.exportStatus(1000)).toMatchObject({ status: 'failed', error: 'Could not render animation frame.' });
  });

  it('renders from a copy of the document taken before it answers', async () => {
    const { adapter } = setup();
    let release = (_png: Uint8Array<ArrayBuffer>) => {};
    anim.pngFrame.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await adapter.startExport('doc-1', { format: 'png_sequence', transparent: false, perDrawing: true });
    expect(tauri.invoke).toHaveBeenCalledWith('agent_export_begin', { docId: 'doc-1', exportId: exportId(), folderName: 'Doc' });
    expect(exportId()).not.toBe('doc-1');
    expect(getAgentExportBusy()).toMatch(/export_status/);
    expect(useAgentExportStore.getState().running).toMatchObject({ done: 0, total: 2 });

    release(new Uint8Array([1]));
    expect(await adapter.exportStatus(1000)).toMatchObject({ status: 'done' });
    expect(ended()).toEqual([{ exportId: exportId(), keep: true }]);
    expect(getAgentExportBusy()).toBeNull();
  });

  it('cancels for the artist, stops writing and removes what it made', async () => {
    const { adapter } = setup();
    let release = (_png: Uint8Array<ArrayBuffer>) => {};
    anim.pngFrame.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await adapter.startExport('doc-1', { format: 'png_sequence', transparent: false, perDrawing: true });
    const cancelled = useAgentExportStore.getState().running!.cancel();
    release(new Uint8Array([1]));
    await cancelled;

    expect(await adapter.exportStatus(0)).toMatchObject({ status: 'failed', error: expect.stringMatching(/cancelled/) });
    expect(writes()).toEqual([]);
    // At once, and again once nothing can still be writing.
    expect(ended()).toEqual([{ exportId: exportId(), keep: false }, { exportId: exportId(), keep: false }]);
    expect(getAgentExportBusy()).toBeNull();
  });

  it('removes what a failed export made', async () => {
    const { adapter } = setup();
    anim.pngFrame.mockRejectedValueOnce(new Error('Could not render PNG frame.'));
    await adapter.startExport('doc-1', { format: 'png_sequence', transparent: false, perDrawing: true });
    expect(await adapter.exportStatus(1000)).toMatchObject({ status: 'failed', error: 'Could not render PNG frame.' });
    expect(ended()).toEqual([{ exportId: exportId(), keep: false }]);
  });
});
