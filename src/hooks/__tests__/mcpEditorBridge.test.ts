import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import type { AnimationTimeline, LayerItem } from '../../types/editor';

const bridge = vi.hoisted(() => ({
  nativeTransformBegin: vi.fn(),
  nativeTransformCommit: vi.fn(),
  nativeLiquifyBegin: vi.fn(async () => ['ink']),
  nativeLiquifyStepGpu: vi.fn(async () => ({})),
  nativeLiquifyCommit: vi.fn(async () => ({ layerIds: ['ink'] })),
  nativeLiquifyCancel: vi.fn(async () => {}),
  nativeTransformCancel: vi.fn(async () => {}),
  nativeTransformUpdate: vi.fn(async () => ({})),
  readNativeLayerMaskRgba: vi.fn(),
  ingestNativeDirtyRect: vi.fn(async () => ({})),
  addNativeLayerMask: vi.fn(async () => ({})),
  readNativeLayerBoundsRgba: vi.fn(),
  addNativeLayer: vi.fn(),
  isNativeStrokeActive: vi.fn(async () => false),
  isNativeCanvasActive: vi.fn(() => true),
  nativeGetHistory: vi.fn(async () => ({ entries: [{ id: 'e1' }, { id: 'e2' }], index: 1, canUndo: true, canRedo: false })),
  updateNativeLayer: vi.fn(async () => ({})),
  flattenNativeDocument: vi.fn(async () => ({ width: 64, height: 48, rgba: new Uint8ClampedArray(64 * 48 * 4) })),
  nativeSelectRect: vi.fn(),
  nativeSelectMagicWand: vi.fn(),
  nativeSelectionInvert: vi.fn(),
  nativeSelectionFeather: vi.fn(),
  nativeDeselect: vi.fn(async () => ({ active: false })),
  nativeSelectionFillColor: vi.fn(),
  nativeSelectionMoveToNewLayer: vi.fn(),
  nativeImageOpApply: vi.fn(),
  nativeFloodFillDoc: vi.fn(),
  deleteNativeLayer: vi.fn(),
  reorderNativeLayers: vi.fn(),
  duplicateNativeLayer: vi.fn(),
  subscribeNativeStrokeCommitted: vi.fn(() => () => {}),
}));
const ipc = vi.hoisted(() => ({
  mcpDrawStrokes: vi.fn(async () => ({ modified: true })),
  mcpPaintTransaction: vi.fn(async () => ({ modified: true, entryId: 'agent', changedLayerIds: [] })),
}));
const recovery = vi.hoisted(() => ({ notifyExternalEdit: vi.fn(), isStrokeInProgress: vi.fn(() => false) }));

vi.mock('../../utils/nativeEngineBridge', () => ({
  ...bridge,
  getHistorySnapshotEntries: (s: { entries: unknown[] }) => s.entries,
  fromNativeLayerNodeMeta: (meta: object) => ({ ...meta }),
  buildNativeBrushConfigPayload: vi.fn(async () => ({})),
  clearNativeLayer: vi.fn(),
  mergeNativeDown: vi.fn(),
  nativeGradientCommit: vi.fn(),
  nativeLassoFillDoc: vi.fn(),
  nativePickColor: vi.fn(),
  nativeRasterizeBezier: vi.fn(),
  nativeSelectionClearOutside: vi.fn(),
  nativeSelectionClearPixels: vi.fn(),
  nativeSelectionExpand: vi.fn(),
  nativeSelectLasso: vi.fn(),
  nativeSelectLayerAlpha: vi.fn(),
  nativeShapeCommit: vi.fn(),
  renderNativeNavigatorPreview: vi.fn(),
}));
vi.mock('../../services/mcp/mcpIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/mcp/mcpIpc')>()),
  ...ipc,
}));
vi.mock('../../utils/vectorLayerRenderer', () => ({ syncVectorObjectLayerToGrid: vi.fn(async () => {}) }));
vi.mock('../../services/recoveryService', () => ({ recoveryService: recovery }));
// The files adapter asks whether the app is closing; the real module loads the collaboration bridge.
vi.mock('../../utils/appCloseFlow', () => ({ isFinalizingAppClose: () => false }));

import { documentStoreActions, useDocumentStore, useUiStore } from '../../stores';
import { mcpSession } from '../../services/mcp/mcpSession';
import { createMcpEditorAdapter, watchArtistInput, type McpEditorBridgeProps } from '../useMcpEditorBridge';

function layer(id: string): LayerItem {
  return { id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null } as LayerItem;
}

const tl: AnimationTimeline = {
  fps: 12,
  totalFrames: 24,
  currentFrame: 0,
  cels: { 0: 'ink' },
  onionSkin: { enabled: false, prevFrames: 0, nextFrames: 0, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
  isPlaying: false,
  loop: true,
};

function setup(overrides: Partial<McpEditorBridgeProps> = {}) {
  const layersRef = { current: [layer('ink'), layer('paper')] } as MutableRefObject<LayerItem[]>;
  const props: McpEditorBridgeProps = {
    handleCreateNewCanvas: vi.fn(),
    layersRef,
    layersSessionId: 'doc-1',
    activeLayerId: 'ink',
    setLayers: vi.fn(),
    setActiveLayerId: vi.fn(),
    updateLayerThumbnail: vi.fn(),
    isDrawingRef: { current: false },
    transformSession: null,
    selection: null,
    isCollabActive: false,
    isCollabModalOpen: false,
    handlersTimeline: tl,
    handleAnimationCelAction: vi.fn(),
    handleUpdateAnimationTimeline: vi.fn(async () => {}),
    removeAnimationCel: vi.fn(async () => {}),
    jumpToHistoryIndex: vi.fn(async () => {}),
    handleResizeCanvas: vi.fn(),
    handleSelectDocument: vi.fn(),
    handleProcessFile: vi.fn(async () => {}),
    ...overrides,
  };
  const ref = { current: props } as MutableRefObject<McpEditorBridgeProps>;
  return { props, ref, adapter: createMcpEditorAdapter(ref) };
}

describe('MCP editor adapter', () => {
  beforeEach(() => {
    useDocumentStore.setState({
      activeDocumentId: 'doc-1',
      documents: [{ id: 'doc-1', name: 'Doc', animation: tl } as never],
      dimensions: { width: 640, height: 480 } as never,
      colorMode: 'color',
      animationTimeline: tl,
    });
    vi.clearAllMocks();
  });
  afterEach(() => {
    useDocumentStore.setState({ activeDocumentId: null, documents: [], animationTimeline: null });
  });

  it('snapshots only the active document whose layers are loaded', () => {
    const { adapter, ref } = setup();
    expect(adapter.getSnapshot()).toMatchObject({ docId: 'doc-1', width: 640, height: 480, timeline: tl });
    ref.current = { ...ref.current, layersSessionId: 'doc-2' };
    expect(adapter.getSnapshot()).toBeNull();
  });

  it('keys revisions on the native history position', async () => {
    const { adapter } = setup();
    expect(await adapter.getHistoryKey('doc-1')).toBe('1:e2:2');
    expect(await adapter.getHistoryPosition('doc-1', 'e1')).toBe(0);
    expect(await adapter.getHistoryPosition('doc-1', 'gone')).toBeNull();
  });

  it.each([
    [{ isDrawingRef: { current: true } }, /drawing/],
    [{ transformSession: { active: true } as never }, /transforming/],
    [{ selection: {} as never }, /selection/],
    [{ isCollabActive: true }, /collaboration/],
  ])('reports conflicts with the artist (%#)', async (over, message) => {
    const { adapter } = setup(over as Partial<McpEditorBridgeProps>);
    expect(await adapter.getBusyReason()).toMatch(message);
  });

  it('reports open dialogs, playback and an active native stroke', async () => {
    const { adapter } = setup();
    expect(await adapter.getBusyReason()).toBeNull();
    useUiStore.setState({ isSettingsModalOpen: true });
    expect(await adapter.getBusyReason()).toMatch(/dialog/);
    useUiStore.setState({ isSettingsModalOpen: false });
    useUiStore.setState({ isAnimationExportModalOpen: true });
    expect(await adapter.getBusyReason()).toMatch(/dialog/);
    useUiStore.setState({ isAnimationExportModalOpen: false });
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: { ...tl, isPlaying: true } } as never] });
    expect(await adapter.getBusyReason()).toMatch(/playing/);
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: tl } as never] });
    bridge.isNativeStrokeActive.mockResolvedValueOnce(true);
    expect(await adapter.getBusyReason()).toMatch(/drawing/);
  });

  it('traces an agent transform from the actual selection center rather than the viewport center', async () => {
    const { adapter } = setup();
    bridge.nativeTransformBegin.mockResolvedValueOnce({ active: true, sourceBounds: { x: 40, y: 50, width: 20, height: 30 } });
    bridge.nativeTransformCommit.mockResolvedValueOnce({ modified: true });
    const cursor = vi.fn();
    await adapter.transformLayer('doc-1', {
      layerIds: ['ink'], translateX: 8, translateY: -5, rotationRadians: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false, region: null,
    }, cursor);
    expect(cursor).toHaveBeenCalledWith([[{ x: 50, y: 65 }, { x: 58, y: 60 }]]);
  });

  it('sends strokes with the agreed camelCase payload', async () => {
    const { adapter } = setup();
    const strokes = [{ color: '#000000', size: 2, opacity: 1, points: [{ x: 1, y: 2, pressure: 1 }] }];
    await adapter.drawStrokes({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, 'ink', strokes);
    expect(ipc.mcpDrawStrokes).toHaveBeenCalledWith({ sessionId: 's', requestId: 'r', docId: 'doc-1', layerId: 'ink', strokes });
  });

  it('refuses to draw once the tab changed', async () => {
    const { adapter } = setup();
    useDocumentStore.setState({ activeDocumentId: 'doc-2' });
    await expect(
      adapter.drawStrokes({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, 'ink', [])
    ).rejects.toThrow(/active tab/);
    expect(ipc.mcpDrawStrokes).not.toHaveBeenCalled();
  });

  it('adds a layer to the editor only after the native document committed it', async () => {
    let commit!: (v: unknown) => void;
    bridge.addNativeLayer.mockImplementationOnce(() => new Promise((r) => (commit = r)));
    const { adapter, props } = setup();
    const pending = adapter.createLayer('doc-1', 'Sketch', 'paper');
    await Promise.resolve();
    expect(props.setLayers).not.toHaveBeenCalled();
    const [, created, index, recordHistory] = bridge.addNativeLayer.mock.calls[0] as unknown as [string, LayerItem, number, boolean];
    expect(created).toMatchObject({ name: 'Sketch', type: 'raster', parentId: null });
    expect(index).toBe(1);
    expect(recordHistory).toBe(true);
    commit({});
    const { layerId } = await pending;
    expect(props.layersRef.current.map((l) => l.id)).toEqual(['ink', layerId, 'paper']);
    expect(props.setActiveLayerId).toHaveBeenCalledWith(layerId);
  });

  it('leaves the editor unchanged when the native layer add fails', async () => {
    bridge.addNativeLayer.mockRejectedValueOnce(new Error('nope'));
    const { adapter, props } = setup();
    await expect(adapter.createLayer('doc-1', 'Sketch', null)).rejects.toThrow('nope');
    expect(props.setLayers).not.toHaveBeenCalled();
  });

  it('awaits the cel commit from the shared animation handler', async () => {
    let commit!: () => void;
    const committed = new Promise<void>((r) => (commit = r));
    const handleAnimationCelAction = vi.fn(() => ({ layerId: 'cel-2', startFrame: 2, duration: 1, committed }));
    const { adapter } = setup({ handleAnimationCelAction });
    let done = false;
    const pending = adapter.createCel('doc-1', 2, 'main').then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(handleAnimationCelAction).toHaveBeenCalledWith('at-playhead', 2, true, 'main');
    expect(done).toBe(false);
    commit();
    expect(await pending).toEqual({ layerId: 'cel-2', startFrame: 2, duration: 1 });
  });

  it('does not start a cel edit from a stale timeline', async () => {
    const handleAnimationCelAction = vi.fn();
    const { adapter } = setup({ handleAnimationCelAction, handlersTimeline: { ...tl } });
    await expect(adapter.duplicateCel('doc-1', 0, 'main')).rejects.toThrow(/still updating/);
    expect(handleAnimationCelAction).not.toHaveBeenCalled();
  });

  it('renders the preview with only the current frame\'s cel visible', async () => {
    const animated = { ...tl, currentFrame: 2, cels: { 0: 'a', 1: 'a', 2: 'b', 3: 'gone' } };
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: animated } as never] });
    const { adapter, props } = setup();
    props.layersRef.current = [layer('a'), layer('b'), layer('paper')];
    const img = await adapter.renderPreview('doc-1', 256);
    expect(bridge.flattenNativeDocument).toHaveBeenCalledWith('doc-1', {
      maxDim: 256,
      fillWhiteBackground: true,
      celVisibilityOverrides: { a: false, b: true },
    });
    expect(img).toMatchObject({ width: 64, height: 48, frame: 2 });
  });

  it('shows the current face and mouth in canvas_preview and skips hidden tracks', async () => {
    const animated = {
      ...tl, currentFrame: 2, cels: { 0: 'face', 2: 'turn' },
      tracks: [
        { id: 'voice', name: 'Mouth', cels: { 1: 'closed', 2: 'open' } },
        { id: 'rough', name: 'Rough', cels: { 2: 'guide' }, hidden: true },
      ],
    };
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: animated } as never] });
    const { adapter, props } = setup();
    expect(adapter.groups.vector.commit).toBeTypeOf('function');
    props.layersRef.current = ['face', 'turn', 'closed', 'open', 'guide', 'paper'].map((id) => layer(id));
    await adapter.renderPreview('doc-1', 256);
    expect(bridge.flattenNativeDocument).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      celVisibilityOverrides: { face: false, turn: true, closed: false, open: true, guide: false },
    }));
  });

  it('renders a drawing without a timeline as it is, with no frame', async () => {
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: null } as never], animationTimeline: null });
    const { adapter } = setup();
    const img = await adapter.renderPreview('doc-1', 512);
    expect(bridge.flattenNativeDocument).toHaveBeenCalledWith('doc-1', {
      maxDim: 512,
      fillWhiteBackground: true,
      celVisibilityOverrides: {},
    });
    expect(img?.frame).toBeNull();
  });

  it('selects the frame\'s cel in the engine before frame_select returns', async () => {
    const animated = { ...tl, cels: { 0: 'ink', 3: 'cel-b', 4: 'cel-b' } };
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: animated } as never] });
    let engineReady!: () => void;
    const activeLayerIdRef = { current: 'ink' };
    const setActiveLayerId = vi.fn((id: string) => {
      activeLayerIdRef.current = id;
      return new Promise<void>((resolve) => { engineReady = resolve; });
    });
    const { adapter, props } = setup({ activeLayerIdRef, setActiveLayerId });
    props.layersRef.current = [layer('ink'), layer('cel-b')];
    let settled = false;
    const pending = adapter.selectFrame('doc-1', 4).then((r) => {
      settled = true;
      return r;
    });
    await Promise.resolve();
    expect(setActiveLayerId).toHaveBeenCalledWith('cel-b');
    expect(setActiveLayerId).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    engineReady();
    expect(await pending).toEqual({ activeLayerId: 'cel-b' });
    // The React prop is still the old layer; the snapshot follows the selection.
    expect(adapter.getSnapshot()?.activeLayerId).toBe('cel-b');
    expect(adapter.getSnapshot()?.timeline?.currentFrame).toBe(4);
  });

  it('names the track to the app, and selects the drawing of the artist\'s track on frame_select', async () => {
    const animated = {
      ...tl, cels: { 0: 'ink' }, activeTrackId: 'track-2',
      tracks: [{ id: 'track-2', name: 'Mouth', cels: { 4: 'mouth' } }],
    };
    useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: animated } as never] });
    const activeLayerIdRef = { current: 'ink' };
    const setActiveLayerId = vi.fn((id: string) => { activeLayerIdRef.current = id; });
    const handleAnimationCelAction = vi.fn(() => ({ layerId: 'copy', startFrame: 5, duration: 1, committed: Promise.resolve() }));
    const removeAnimationCel = vi.fn(async () => {});
    const { adapter, props } = setup({
      activeLayerIdRef, setActiveLayerId, handleAnimationCelAction, removeAnimationCel, handlersTimeline: animated,
    });
    props.layersRef.current = [layer('ink'), layer('mouth')];
    await adapter.duplicateCel('doc-1', 4, 'track-2');
    expect(handleAnimationCelAction).toHaveBeenCalledWith('duplicate-after', 4, true, 'track-2');
    await adapter.deleteCel('doc-1', 4, 'track-2');
    expect(removeAnimationCel).toHaveBeenCalledWith(4, 'track-2');
    expect(await adapter.selectFrame('doc-1', 4)).toEqual({ activeLayerId: 'mouth' });
  });

  it('keeps the current layer when the selected frame is empty', async () => {
    const activeLayerIdRef = { current: 'paper' };
    const { adapter, props } = setup({ activeLayerIdRef });
    expect(await adapter.selectFrame('doc-1', 7)).toEqual({ activeLayerId: 'paper' });
    expect(props.setActiveLayerId).not.toHaveBeenCalled();
  });

  it('undoes an agent timeline edit that native history did not record', async () => {
    const handleUpdateAnimationTimeline = vi.fn(async (next: AnimationTimeline | null) => {
      documentStoreActions.setAnimationTimeline(next, true);
      throw new Error('The undo history is not available, so the change was not recorded.');
    });
    const { adapter } = setup({ handleUpdateAnimationTimeline });
    await expect(adapter.setTimeline('doc-1', { ...tl, fps: 24 }, 'Agent: 24 fps')).rejects.toThrow(/undo history/);
    expect(useDocumentStore.getState().documents[0].animation).toBe(tl);
  });

  it('leaves a newer timeline alone when an agent edit fails', async () => {
    const newer = { ...tl, fps: 30 };
    const handleUpdateAnimationTimeline = vi.fn(async () => {
      documentStoreActions.setAnimationTimeline(newer, true);
      throw new Error('history push failed');
    });
    const { adapter } = setup({ handleUpdateAnimationTimeline });
    await expect(adapter.setTimeline('doc-1', { ...tl, fps: 24 }, 'x')).rejects.toThrow('history push failed');
    expect(useDocumentStore.getState().documents[0].animation).toBe(newer);
  });

  it('marks agent edits dirty, schedules recovery and refreshes thumbnails', () => {
    const { adapter, props } = setup();
    const markDirty = vi.spyOn(documentStoreActions, 'markDocumentDirty');
    adapter.afterAgentEdit('doc-1', ['ink', 'ink']);
    expect(markDirty).toHaveBeenCalledWith('doc-1', true);
    expect(recovery.notifyExternalEdit).toHaveBeenCalledWith('doc-1');
    expect(props.updateLayerThumbnail).toHaveBeenCalledTimes(1);
  });

  describe('region edits', () => {
    const selected = { active: true };
    const rect = { shape: 'rectangle' as const, x: 1, y: 2, width: 30, height: 40, expand: 0, feather: 0, invert: false };
    const invert = { category: 'tonal' as const, tonal: { kind: 'reverse-gradient' as const } };

    it('selects, edits, and leaves nothing selected for the artist', async () => {
      const { adapter, props } = setup();
      const order: string[] = [];
      bridge.nativeSelectRect.mockImplementationOnce(async () => (order.push('select'), selected));
      bridge.nativeSelectionFeather.mockImplementationOnce(async () => (order.push('feather'), selected));
      bridge.nativeSelectionFillColor.mockImplementationOnce(async () => (order.push('fill'), { modified: true }));
      bridge.nativeDeselect.mockImplementationOnce(async () => (order.push('deselect'), { active: false }));
      const res = await adapter.editRegion('doc-1', 'paper', { ...rect, feather: 4 }, { kind: 'fill', color: '#FF0000', opacity: 1 });
      expect(res).toEqual({ modified: true });
      expect(order).toEqual(['select', 'feather', 'fill', 'deselect']);
      expect(bridge.nativeSelectionFillColor).toHaveBeenCalledWith(expect.objectContaining({ layerId: 'paper' }));
      expect(props.setActiveLayerId).not.toHaveBeenCalled();
    });

    it('clears the selection when the edit fails or the region is empty', async () => {
      const { adapter } = setup();
      bridge.nativeSelectRect.mockResolvedValue(selected);
      bridge.nativeImageOpApply.mockRejectedValueOnce(new Error('tile unavailable'));
      await expect(adapter.adjustLayer('doc-1', 'ink', invert, rect)).rejects.toThrow('tile unavailable');
      expect(bridge.nativeDeselect).toHaveBeenCalledTimes(1);

      bridge.nativeSelectMagicWand.mockResolvedValueOnce({ active: false });
      const wand = { shape: 'magic_wand' as const, x: 1, y: 1, tolerance: 32, contiguous: true, allLayers: false, expand: 0, feather: 0, invert: false };
      await expect(adapter.adjustLayer('doc-1', 'ink', invert, wand)).rejects.toThrow(/region is empty/);
      expect(bridge.nativeImageOpApply).toHaveBeenCalledTimes(1);
      expect(bridge.nativeDeselect).toHaveBeenCalledTimes(2);
    });

    it('waits until the editor has seen the selection go', async () => {
      const { adapter, ref } = setup();
      bridge.nativeSelectRect.mockResolvedValueOnce(selected);
      bridge.nativeImageOpApply.mockImplementationOnce(async () => {
        ref.current = { ...ref.current, selection: {} as never };
        setTimeout(() => (ref.current = { ...ref.current, selection: null }), 40);
        return { modified: true };
      });
      await adapter.adjustLayer('doc-1', 'ink', invert, rect);
      expect(await adapter.getBusyReason()).toBeNull();
    });

    it('adds the new layer right above its source', async () => {
      const { adapter, props } = setup();
      bridge.nativeSelectRect.mockResolvedValueOnce(selected);
      bridge.nativeSelectionMoveToNewLayer.mockImplementationOnce(async (id: string) => ({ layers: [layer('ink'), layer(id), layer('paper')] }));
      const { newLayerId } = await adapter.editRegion('doc-1', 'paper', rect, { kind: 'move_to_new_layer' });
      expect(props.layersRef.current.map((l) => l.id)).toEqual(['ink', newLayerId, 'paper']);
    });
  });

  it('adds text as an editable layer once the native document has it', async () => {
    const { adapter, props } = setup();
    bridge.addNativeLayer.mockResolvedValueOnce({ layers: [] });
    const { layerId } = await adapter.addText('doc-1', {
      text: 'Mika\nage 19', x: 10.4, y: 20, size: 48, color: '#2B1B3D', bold: true, italic: false,
      align: 'center', vertical: false, maxWidth: null, outline: { color: '#FFFFFF', width: 4 },
    });
    const added = props.layersRef.current[0];
    expect(added).toMatchObject({ id: layerId, type: 'text', name: 'Mika age 19' });
    expect(added.textData).toMatchObject({ text: 'Mika\nage 19', x: 10, y: 20, fontSize: 48, outline: true, outlineWidth: 4, align: 'center' });
    bridge.addNativeLayer.mockResolvedValueOnce(null);
    await expect(adapter.addText('doc-1', { text: 'x' } as never)).rejects.toThrow();
  });

  it('sends a paint transaction without the fields the native command refuses', async () => {
    const { adapter } = setup();
    const call = { sessionId: 's', requestId: 'r', docId: 'doc-1', historyKey: '1:e2:2', operations: [], tips: [] };
    await adapter.paintTransaction({ ...call, clientId: 'agent-a' });
    expect(ipc.mcpPaintTransaction).toHaveBeenCalledWith(call);
  });

  it('refuses a paint transaction once the tab changed', async () => {
    const { adapter } = setup();
    useDocumentStore.setState({ activeDocumentId: 'doc-2' });
    await expect(
      adapter.paintTransaction({ sessionId: 's', requestId: 'r', docId: 'doc-1', historyKey: '', operations: [], tips: [] })
    ).rejects.toThrow(/active tab/);
    expect(ipc.mcpPaintTransaction).not.toHaveBeenCalled();
  });

  describe('a cel that is not on screen', () => {
    const animated = { ...tl, currentFrame: 0, cels: { 0: 'ink', 1: 'held', 2: 'held', 3: 'later' } };
    beforeEach(() => {
      useDocumentStore.setState({ documents: [{ id: 'doc-1', name: 'Doc', animation: animated } as never] });
    });

    it('is drawn on without becoming the active layer or moving the playhead', async () => {
      const { adapter, props } = setup();
      await adapter.drawStrokes({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, 'held', []);
      bridge.nativeFloodFillDoc.mockResolvedValueOnce({ modified: true });
      await adapter.fillArea('doc-1', {
        layerId: 'held', x: 1, y: 1, color: '#000000', tolerance: 32, opacity: 1, closeGap: 0, expand: 0,
        referAllLayers: false, boundaryLayerId: null,
      });
      expect(bridge.nativeFloodFillDoc.mock.calls[0][0]).toMatchObject({ layerId: 'held', hiddenLayerIds: ['ink', 'later'] });
      expect(props.setActiveLayerId).not.toHaveBeenCalled();
      expect(useDocumentStore.getState().documents[0].animation).toBe(animated);
    });

    it('is read by the magic wand with only its own frame\'s cel showing', async () => {
      const { adapter, props } = setup();
      bridge.nativeSelectMagicWand.mockResolvedValueOnce({ active: true });
      bridge.nativeImageOpApply.mockResolvedValueOnce({ modified: true });
      const wand = { shape: 'magic_wand' as const, x: 1, y: 1, tolerance: 32, contiguous: true, allLayers: false, expand: 0, feather: 0, invert: false };
      await adapter.adjustLayer('doc-1', 'held', { category: 'tonal', tonal: { kind: 'reverse-gradient' } }, wand);
      expect(bridge.nativeSelectMagicWand).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: 'held', hiddenCelIds: ['ink', 'later'], referMode: 'active' })
      );
      expect(props.setActiveLayerId).not.toHaveBeenCalled();
    });
  });

  it('tells a saved document from an edited one, and can put that back', () => {
    const { adapter } = setup();
    expect(adapter.isDocumentDirty!('doc-1')).toBe(false);
    adapter.afterAgentEdit('doc-1', []);
    expect(adapter.isDocumentDirty!('doc-1')).toBe(true);
    adapter.markDocumentClean!('doc-1');
    expect(adapter.isDocumentDirty!('doc-1')).toBe(false);
  });

  it('removes deleted layers after the native commit and moves off them', async () => {
    const { adapter, props } = setup();
    bridge.deleteNativeLayer.mockResolvedValueOnce({ layers: [{ id: 'paper' }], activeLayerId: 'paper' });
    await adapter.deleteLayer('doc-1', 'ink');
    expect(props.layersRef.current.map((l) => l.id)).toEqual(['paper']);
    expect(props.setActiveLayerId).toHaveBeenCalledWith('paper');
    bridge.reorderNativeLayers.mockResolvedValueOnce(null);
    await expect(adapter.arrangeLayers('doc-1', [layer('x')])).rejects.toThrow(/could not be moved/);
    expect(props.layersRef.current.map((l) => l.id)).toEqual(['paper']);
  });

  it('passes the verified history tip on, so a late artist edit is not undone', async () => {
    const { adapter, props } = setup();
    const guard = { docId: 'doc-1', entryId: 'e2', index: 1 };
    await adapter.undoTo('doc-1', 0, guard);
    expect(props.jumpToHistoryIndex).toHaveBeenCalledWith(0, guard);
  });

  it("counts what the artist does, so their change is not taken for the agent's", () => {
    const { adapter } = setup();
    const target = new EventTarget();
    const stop = watchArtistInput(target);
    const before = adapter.getArtistInputCount!();
    target.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Control' }));
    expect(adapter.getArtistInputCount!()).toBe(before);
    target.dispatchEvent(new Event('pointerdown'));
    target.dispatchEvent(Object.assign(new Event('keydown'), { key: 'z' }));
    expect(adapter.getArtistInputCount!()).toBe(before + 2);
    stop();
    target.dispatchEvent(new Event('pointerdown'));
    expect(adapter.getArtistInputCount!()).toBe(before + 2);
  });

  it('commits nothing once agent access was turned off while it was waiting', async () => {
    const { adapter } = setup();
    bridge.nativeTransformBegin.mockImplementationOnce(async () => {
      mcpSession.revocations++;
      return { active: true };
    });
    await expect(
      adapter.transformLayer('doc-1', {
        layerIds: ['ink'], translateX: 5, translateY: 0, scaleX: 1, scaleY: 1, rotationRadians: 0,
        flipX: false, flipY: false, region: null,
      })
    ).rejects.toThrow(/turned off/);
    expect(bridge.nativeTransformCommit).not.toHaveBeenCalled();
  });

  it('stops a liquify, and commits nothing, once agent access is turned off', async () => {
    const { adapter } = setup();
    bridge.nativeLiquifyStepGpu.mockImplementationOnce(async () => {
      mcpSession.revocations++;
      return {};
    });
    const step = { from: { x: 0, y: 0 }, to: { x: 5, y: 0 }, pressure: 1, dwell: false };
    const stroke = { mode: 'push' as const, size: 40, strength: 0.5, hardness: 0.5, steps: [step, step, step] };
    await expect(adapter.groups.layerShapes.liquify('doc-1', ['ink'], [stroke])).rejects.toThrow(/turned off/);
    expect(bridge.nativeLiquifyStepGpu).toHaveBeenCalledTimes(1);
    expect(bridge.nativeLiquifyCommit).not.toHaveBeenCalled();
    expect(bridge.nativeLiquifyCancel).toHaveBeenCalled();
  });

  it('commits no warp once agent access is turned off', async () => {
    const { adapter } = setup();
    bridge.nativeTransformBegin.mockImplementationOnce(async () => {
      mcpSession.revocations++;
      return { active: true };
    });
    const warp = { mode: 'puppet' as const, pins: [{ from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }] };
    await expect(adapter.groups.layerShapes.warp('doc-1', ['ink'], warp)).rejects.toThrow(/turned off/);
    expect(bridge.nativeTransformCommit).not.toHaveBeenCalled();
    expect(bridge.nativeTransformCancel).toHaveBeenCalled();
  });

  it('paints no mask once agent access is turned off while the area was worked out', async () => {
    const { adapter } = setup();
    bridge.readNativeLayerMaskRgba.mockImplementationOnce(async () => {
      mcpSession.revocations++;
      return { width: 640, height: 480, rgba: new Uint8ClampedArray(640 * 480 * 4).fill(255) };
    });
    const area = { shape: 'rectangle' as const, x: 0, y: 0, width: 2, height: 2, expand: 0, feather: 0, invert: false };
    await expect(adapter.groups.layerEffects.paintMask('doc-1', 'ink', area, false)).rejects.toThrow(/turned off/);
    expect(bridge.ingestNativeDirtyRect).not.toHaveBeenCalled();
  });

  it('adds no mask once agent access is turned off while its area was worked out', async () => {
    const { adapter } = setup();
    bridge.readNativeLayerBoundsRgba.mockImplementationOnce(async () => {
      mcpSession.revocations++;
      return { x: 0, y: 0, width: 1, height: 1, rgba: new Uint8ClampedArray([0, 0, 0, 255]) };
    });
    const painted = { shape: 'layer_pixels' as const, expand: 0, feather: 0, invert: false };
    await expect(adapter.groups.layerEffects.addMask('doc-1', 'ink', painted)).rejects.toThrow(/turned off/);
    expect(bridge.addNativeLayerMask).not.toHaveBeenCalled();
  });
});
