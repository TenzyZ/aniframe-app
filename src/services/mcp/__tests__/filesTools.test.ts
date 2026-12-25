import { describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { McpCallToolResult } from '../mcpIpc';
import { McpSessionController, useMcpSessionStore, type McpSessionDeps } from '../mcpSession';
import type { FilesAdapter } from '../tools/files';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };
const link = { link: true };
const PNG = btoa('\x89PNG\r\n\x1a\nrest');

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

const timeline: AnimationTimeline = {
  fps: 12,
  totalFrames: 24,
  currentFrame: 0,
  cels: { 0: 'cel-0', 12: 'cel-12' },
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
  isPlaying: false,
  loop: true,
};

const done = {
  status: 'done' as const, format: 'gif' as const, done: 24, total: 24, width: 100, height: 100, fps: 12,
  path: 'C:\\Docs\\Aniframe\\Doc.gif', bytes: 10,
};

function setup({ open = true, busy = null as string | null, animated = false } = {}) {
  let history = 1;
  let docId: string | null = open ? 'doc-1' : null;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 100, height: 100, colorMode: 'color',
    layers: [
      layer('ink'), layer('hidden', { visible: false }), layer('cel-0'), layer('cel-12'),
      layer('locked-folder', { type: 'folder', locked: true }), layer('inside', { parentId: 'locked-folder' }),
      layer('layer-bg'),
    ],
    activeLayerId: 'ink',
    timeline: animated ? timeline : null,
  };
  const files = {
    listDocuments: vi.fn(async () => ({ tabs: [], recent: [{ id: 'doc-9', name: 'Old.ink', lastOpened: '2026-01-01' }], folder: [] })),
    listRestorePoints: vi.fn(async () => []),
    openDocument: vi.fn(async () => {
      docId = 'doc-2';
      return 'doc-2';
    }),
    saveCopy: vi.fn(async () => ({ path: 'C:\\Docs\\Aniframe\\Doc.ink', bytes: 5 })),
    readImage: vi.fn(async () => new Uint8Array([1, 2, 3])),
    importImage: vi.fn(async () => {
      history++;
      return { layerId: 'ref', x: 0, y: 25, width: 100, height: 50 };
    }),
    exportImage: vi.fn(async () => ({ path: 'C:\\Docs\\Aniframe\\Doc.png', width: 100, height: 100, bytes: 7 })),
    startExport: vi.fn(async () => {}),
    exportStatus: vi.fn<FilesAdapter['exportStatus']>(async () => done),
  } satisfies FilesAdapter;
  const adapter = {
    getActiveDocId: () => docId,
    getSnapshot: () => (docId ? { ...snapshot, docId } : null),
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_docId: string, id: string) => Number(id.slice(1)),
    getBusyReason: vi.fn(async () => busy),
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)!.visible,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(),
    undoTo: vi.fn(async (_doc: string, index: number) => {
      history = index;
    }),
    groups: { files },
  } as unknown as McpEditorAdapter;
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const artistDraws = () => void history++;
  return { adapter, files, revision, artistDraws };
}

const call = (adapter: McpEditorAdapter, name: string, args: unknown = {}, options: { link?: boolean } = link) =>
  dispatchMcpTool(ctx, name, args, adapter, options);

const errorOf = (result: McpCallToolResult) => String(result.structuredContent?.error ?? '');

describe('files tools', () => {
  it('offer only image_import on one-time grants', () => {
    const names = (access: 'document' | 'new-canvas' | 'link') => buildMcpToolDefinitions(access).map((d) => d.name);
    const linked = ['document_list', 'document_open', 'document_save', 'image_export', 'animation_export', 'export_status'];
    expect(names('link')).toEqual(expect.arrayContaining([...linked, 'image_import']));
    for (const access of ['document', 'new-canvas'] as const) {
      expect(names(access)).toContain('image_import');
      expect(names(access).filter((name) => linked.includes(name))).toEqual([]);
    }
    for (const def of buildMcpToolDefinitions('link')) {
      if (linked.includes(def.name) || def.name === 'image_import') expect(def.description.length, def.name).toBeLessThan(600);
    }
  });

  it('list and open documents with no canvas open', async () => {
    const { adapter, files } = setup({ open: false });
    const listed = await call(adapter, 'document_list');
    expect(listed.structuredContent).toMatchObject({ recent: [{ id: 'doc-9' }] });
    const opened = await call(adapter, 'document_open', { id: 'doc-9' });
    expect(files.openDocument).toHaveBeenCalledWith({ id: 'doc-9' }, expect.any(Function));
    expect(adapter.getBusyReason).toHaveBeenCalledWith(true);
    expect(opened.structuredContent).toMatchObject({ docId: 'doc-2', needsCanvas: false });
  });

  it('open a project by name, and refuse both, neither or a busy editor', async () => {
    const { adapter, files } = setup();
    expect((await call(adapter, 'document_open', { file: 'Hero.ink' })).isError).toBeFalsy();
    expect(files.openDocument).toHaveBeenCalledWith({ file: 'Hero.ink' }, expect.any(Function));
    files.openDocument.mockClear();
    expect(errorOf(await call(setup().adapter, 'document_open', {}))).toMatch(/id or file/);
    expect(errorOf(await call(setup().adapter, 'document_open', { id: 'a', file: 'b' }))).toMatch(/id or file/);
    const busy = setup({ busy: 'The artist is drawing.' });
    expect((await call(busy.adapter, 'document_open', { id: 'doc-9' })).structuredContent?.retryable).toBe(true);
    expect(busy.files.openDocument).not.toHaveBeenCalled();
    expect(errorOf(await call(setup().adapter, 'document_open', { id: 'doc-9' }, {}))).toMatch(/permanent agent connection/);
  });

  it('save a copy under a plain name only', async () => {
    const { adapter, files } = setup();
    const saved = await call(adapter, 'document_save', { name: 'Backup' });
    expect(files.saveCopy).toHaveBeenCalledWith('doc-1', 'ink', 'Backup');
    expect(saved.content[0]).toMatchObject({ text: expect.stringContaining("own file was not changed") });
    await call(adapter, 'document_save', { format: 'psd' });
    expect(files.saveCopy).toHaveBeenLastCalledWith('doc-1', 'psd', undefined);
    for (const name of ['..\\up', 'C:/x', 'a/b']) {
      expect(errorOf(await call(adapter, 'document_save', { name }))).toMatch(/not a path/);
    }
    expect(errorOf(await call(adapter, 'document_save', { name: '...' }))).toMatch(/letters or digits/);
    expect((await call(setup({ busy: 'A dialog is open in Aniframe.' }).adapter, 'document_save')).isError).toBe(true);
    expect(files.saveCopy).toHaveBeenCalledTimes(2);
  });

  it('import picture data on any connection, as one change agent_undo takes back', async () => {
    const { adapter, files, revision } = setup();
    const placed = await call(
      adapter,
      'image_import',
      { expectedRevision: await revision(), data: `data:image/png;base64,${PNG}`, belowLayerId: 'ink', opacity: 0.5 },
      {}
    );
    expect(placed.structuredContent).toMatchObject({ layerId: 'ref', width: 100, height: 50 });
    expect(files.importImage).toHaveBeenCalledWith('doc-1', {
      bytes: Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)),
      name: 'Reference', fit: 'contain', x: undefined, y: undefined, opacity: 0.5, belowLayerId: 'ink',
      beforeCommit: expect.any(Function),
    });
    expect(adapter.afterAgentEdit).toHaveBeenCalledWith('doc-1', ['ref']);
    await call(adapter, 'agent_undo', { expectedRevision: await revision() });
    expect(adapter.undoTo).toHaveBeenCalledWith('doc-1', 1, expect.anything());
  });

  it('import a file by path on the permanent connection, named after it', async () => {
    const { adapter, files, revision } = setup();
    await call(adapter, 'image_import', { expectedRevision: await revision(), path: 'C:\\refs\\Castle.jpg', fit: 'cover' });
    expect(files.readImage).toHaveBeenCalledWith('C:\\refs\\Castle.jpg');
    expect(files.importImage).toHaveBeenCalledWith('doc-1', expect.objectContaining({ name: 'Castle', fit: 'cover' }));
  });

  it('refuse imports that cannot apply', async () => {
    const { adapter, files, revision } = setup();
    const refusals: Array<[Record<string, unknown>, RegExp, { link?: boolean }?]> = [
      [{ path: 'C:\\a.png' }, /permanent agent connection/, {}],
      [{}, /path or data/],
      [{ path: 'C:\\a.png', data: PNG }, /path or data/],
      [{ data: '***' }, /not valid base64/],
      [{ data: btoa('a password') }, /must be a PNG/],
      [{ data: PNG, belowLayerId: 'layer-bg' }, /Background/],
      [{ data: PNG, belowLayerId: 'inside' }, /locked/],
      [{ data: PNG, belowLayerId: 'gone' }, /does not exist/],
      [{ data: PNG, name: '  ' }, /blank/],
    ];
    for (const [args, message, options] of refusals) {
      const result = await call(adapter, 'image_import', { expectedRevision: await revision(), ...args }, options ?? link);
      expect(errorOf(result), JSON.stringify(args)).toMatch(message);
    }
    expect(errorOf(await call(adapter, 'image_import', { expectedRevision: 'old', data: PNG }))).toMatch(/changed since/);
    expect(files.importImage).not.toHaveBeenCalled();
  });

  it('import nothing when the artist drew while the picture was read', async () => {
    const { adapter, files, revision, artistDraws } = setup();
    files.readImage.mockImplementation(async () => {
      artistDraws();
      return new Uint8Array([1]);
    });
    const result = await call(adapter, 'image_import', { expectedRevision: await revision(), path: 'C:\\a.png' });
    expect(errorOf(result)).toMatch(/document changed/);
    expect(files.importImage).not.toHaveBeenCalled();
  });

  it('import nothing when the pen is down or access has ended after the resample', async () => {
    let revoked = false;
    const cases: Array<[(test: ReturnType<typeof setup>) => void, RegExp]> = [
      [(test) => vi.mocked(test.adapter.getBusyReason).mockResolvedValue('The artist is drawing.'), /artist is drawing/],
      [() => (revoked = true), /turned off/],
    ];
    for (const [during, message] of cases) {
      const test = setup();
      const committed = vi.fn();
      test.files.importImage.mockImplementation((async (_doc: string, request: { beforeCommit?: () => Promise<void> }) => {
        during(test);
        await request.beforeCommit?.();
        committed();
        return { layerId: 'ref', x: 0, y: 0, width: 1, height: 1 };
      }) as never);
      const args = { expectedRevision: await test.revision(), data: PNG };
      const result = await dispatchMcpTool(ctx, 'image_import', args, test.adapter, { link: true, isRevoked: () => revoked });
      expect(errorOf(result)).toMatch(message);
      expect(committed).not.toHaveBeenCalled();
    }
  });

  it('export a picture and refuse options that do not apply', async () => {
    const { adapter, files } = setup({ animated: true });
    const out = await call(adapter, 'image_export', { frame: 12, transparent: true, scale: 0.5 });
    expect(out.structuredContent).toMatchObject({ path: expect.stringContaining('Doc.png'), width: 100 });
    expect(files.exportImage).toHaveBeenCalledWith('doc-1', {
      format: 'png', name: undefined, frame: 12, layerId: null, transparent: true, scale: 0.5, crop: null,
    });
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ frame: 24 }, /24 frames/],
      [{ frame: 0, layerId: 'ink' }, /not both/],
      [{ layerId: 'hidden' }, /hidden/],
      [{ layerId: 'cel-12' }, /not shown at frame 0/],
      [{ format: 'jpeg', transparent: true }, /no transparency/],
      [{ crop: { x: 50, y: 0, width: 60, height: 10 } }, /fit inside/],
    ];
    for (const [args, message] of refusals) {
      expect(errorOf(await call(adapter, 'image_export', args)), JSON.stringify(args)).toMatch(message);
    }
    expect(errorOf(await call(setup().adapter, 'image_export', { frame: 0 }))).toMatch(/no animation timeline/);
    expect(files.exportImage).toHaveBeenCalledTimes(1);
  });

  it('start an animation export and answer with its result or progress', async () => {
    const { adapter, files } = setup({ animated: true });
    const out = await call(adapter, 'animation_export', { format: 'png_sequence', transparent: true, perDrawing: true });
    expect(files.startExport).toHaveBeenCalledWith('doc-1', {
      format: 'png_sequence', name: undefined, size: undefined, fps: undefined, transparent: true, perDrawing: true,
    });
    expect(files.exportStatus).toHaveBeenCalledWith(15_000);
    expect(out.structuredContent).toMatchObject({ status: 'done', path: done.path });
    files.exportStatus.mockResolvedValueOnce({ ...done, status: 'running', done: 5 });
    const running = await call(adapter, 'animation_export', { format: 'gif' });
    expect(running.structuredContent).toMatchObject({ status: 'running', done: 5, total: 24 });
    expect(running.content[0]).toMatchObject({ text: expect.stringContaining('export_status') });
    files.exportStatus.mockResolvedValueOnce({ ...done, status: 'failed', error: 'FFmpeg encoding failed' });
    expect(errorOf(await call(adapter, 'animation_export', { format: 'mp4' }))).toMatch(/FFmpeg encoding failed/);
  });

  it('refuse animation exports that cannot apply', async () => {
    const { adapter, files } = setup({ animated: true });
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ format: 'gif', transparent: true }, /only apply to png_sequence/],
      [{ format: 'mp4', perDrawing: false }, /only apply to png_sequence/],
      [{ format: 'png_sequence', perDrawing: true, fps: 12 }, /fps does not apply/],
      [{ format: 'gif', fps: 60 }, /50 fps/],
    ];
    for (const [args, message] of refusals) {
      expect(errorOf(await call(adapter, 'animation_export', args)), JSON.stringify(args)).toMatch(message);
    }
    expect(errorOf(await call(setup().adapter, 'animation_export', { format: 'gif' }))).toMatch(/no animation timeline/);
    expect(files.startExport).not.toHaveBeenCalled();
  });

  it('report the last export with no canvas open, or that there is none', async () => {
    const { adapter, files } = setup({ open: false, busy: 'The artist is drawing.' });
    expect((await call(adapter, 'export_status')).structuredContent).toMatchObject({ status: 'done' });
    files.exportStatus.mockResolvedValueOnce(null);
    expect((await call(adapter, 'export_status')).structuredContent).toEqual({ status: 'none' });
  });

  it('include the files guide in aniframe_guide', async () => {
    const guide = await call(setup().adapter, 'aniframe_guide');
    expect(guide.content[0]).toMatchObject({ text: expect.stringContaining('FILES:') });
  });
});

function session() {
  const results: McpCallToolResult[] = [];
  const deps = {
    start: vi.fn(async () => ({ docId: 'doc-1', url: 'u', token: 't', sessionId: 's1' })),
    startLink: vi.fn(async () => ({ sessionId: 's1', command: 'c', args: [] })),
    stop: vi.fn(async () => {}),
    claim: vi.fn(async () => true),
    respond: vi.fn(async (_session: string, _request: string, result: McpCallToolResult) => {
      results.push(result);
    }),
    subscribe: () => () => {},
    subscribeStopped: () => () => {},
  } as unknown as McpSessionDeps;
  const controller = new McpSessionController(useMcpSessionStore, deps);
  const send = async (name: string, args: unknown = {}, docId = '') => {
    await controller.handle({ sessionId: 's1', requestId: 'q', docId, name, arguments: args });
    return results[results.length - 1];
  };
  return { controller, send };
}

describe('files tools on a session', () => {
  it('list and open on the permanent connection with no canvas open', async () => {
    const { controller, send } = session();
    const { adapter, files } = setup({ open: false });
    controller.setAdapter(adapter);
    await controller.setLinkEnabled(true);
    expect((await send('canvas_state')).structuredContent?.next).toMatch(/document_open/);
    expect((await send('document_list')).structuredContent).toMatchObject({ recent: [{ id: 'doc-9' }] });
    // Tools that need a canvas still say so.
    expect(await send('image_import', { expectedRevision: 'r', data: PNG })).toMatchObject({ isError: true });
    expect(files.importImage).not.toHaveBeenCalled();
    expect((await send('document_open', { id: 'doc-9' })).structuredContent).toMatchObject({ docId: 'doc-2' });
    // The permanent connection goes on in the tab that was opened.
    expect((await send('canvas_state')).structuredContent).toMatchObject({ docId: 'doc-2' });
    await controller.setLinkEnabled(false);
  });

  it('give a one-time grant none of it', async () => {
    const { controller, send } = session();
    const { adapter, files } = setup();
    controller.setAdapter(adapter);
    await controller.start('doc-1', 'Doc');
    const refused = await send('document_open', { id: 'doc-9' }, 'doc-1');
    expect(errorOf(refused)).toMatch(/permanent agent connection/);
    expect(files.openDocument).not.toHaveBeenCalled();
    await controller.stop();
  });
});
