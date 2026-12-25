import { describe, expect, it, vi } from 'vitest';

import {
  computeMcpRevision, describeTimeline, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot,
} from '../mcpDispatcher';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import { actions as cursorActions } from '../../../components/canvasArea/AgentCursorOverlay';
import {
  createDefaultAnimationTimeline, editAnimationTrack, getTrackLayerChange, insertCelAtPlayhead,
  insertLayerForCel, removeCelSpanAtFrame, trackView,
} from '../../../utils/animationEngine';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}): LayerItem => ({
  id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal',
  locked: false, collapsed: false, parentId: null, ...extra,
});

const face = (): AnimationTimeline => ({
  ...createDefaultAnimationTimeline(), totalFrames: 24, currentFrame: 0,
  cels: Object.fromEntries(Array.from({ length: 24 }, (_, f) => [f, f < 12 ? 'face-1' : 'face-2'])),
});

const withMouth = (patch: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  ...face(), tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'mouth-1', 1: 'mouth-1' } }], ...patch,
});

/** An editor that applies timeline edits and cel tools to itself, as the app does. */
function setup(timeline: AnimationTimeline | null = face(), extra: Partial<McpEditorAdapter> = {}) {
  let history = 1;
  let made = 0;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Test', width: 800, height: 600, colorMode: 'color',
    layers: ['mouth-1', 'face-2', 'face-1'].map((id) => layer(id)).concat(layer('layer-bg', { name: 'Background' })),
    activeLayerId: 'face-1', timeline,
  };
  const painted: string[] = [];
  const paint = vi.fn(async (_first: unknown, second: unknown) => {
    painted.push(typeof second === 'string' ? second : (second as { layerId: string }).layerId);
    history++;
    return { modified: true };
  });
  const apply = (next: AnimationTimeline, layers = snapshot.layers) => {
    snapshot.timeline = next;
    snapshot.layers = layers;
    history++;
  };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `h${history}`,
    getHistoryPosition: async () => null,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    resolveBrush: vi.fn(async () => null),
    drawStrokes: paint,
    afterAgentEdit: vi.fn(),
    selectFrame: vi.fn(async () => ({ activeLayerId: snapshot.activeLayerId })),
    setTimeline: vi.fn(async (_doc: string, next: AnimationTimeline) => {
      apply(next, getTrackLayerChange(snapshot.timeline!, next, snapshot.layers) ?? snapshot.layers);
    }),
    createCel: vi.fn(async (_doc: string, at: number, track: string) => {
      const id = `new-${++made}`;
      const result = insertCelAtPlayhead(trackView(snapshot.timeline!, track), at, id)!;
      const layers = insertLayerForCel(snapshot.timeline!, track, at, snapshot.layers, layer(id));
      apply(editAnimationTrack(snapshot.timeline!, track, () => result.timeline), layers);
      return { layerId: id, startFrame: result.insertedStartFrame, duration: result.insertedDuration };
    }),
    duplicateCel: vi.fn(async (_doc: string, at: number) => ({ layerId: 'copy', startFrame: at + 1, duration: 1 })),
    deleteCel: vi.fn(async (_doc: string, at: number, track: string) => {
      apply(editAnimationTrack(snapshot.timeline!, track, (view) => removeCelSpanAtFrame(view, at)));
    }),
    groups: {},
    ...extra,
  } as unknown as McpEditorAdapter;
  const call = async (name: string, args: Record<string, unknown> = {}, write = true) => {
    const expectedRevision = computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
    return dispatchMcpTool(ctx, name, write ? { expectedRevision, ...args } : args, adapter);
  };
  return { adapter, snapshot, call, painted };
}

const text = (res: { content: unknown[] }) => (res.content as Array<{ text?: string }>).map((c) => c.text).join(' ');
const ok = async (result: ReturnType<ReturnType<typeof setup>['call']>) => {
  const res = await result;
  expect(res.isError, text(res)).toBeFalsy();
  return res;
};

describe('animating one track without touching another', () => {
  it('animates a mouth and leaves the face’s timing, layers and pixels as they were', async () => {
    const { snapshot, call, painted } = setup();
    const faceCels = { ...snapshot.timeline!.cels };
    const faceLayers = snapshot.layers.filter((l) => l.id.startsWith('face'));
    const before = JSON.stringify(faceLayers);

    const track = (await ok(call('track_create', { name: 'Mouth' }))).structuredContent!.trackId as string;
    const first = (await ok(call('cel_create', { frame: 0, track }))).structuredContent!.layerId as string;
    await ok(call('cel_hold', { frame: 0, duration: 6, track }));
    const second = (await ok(call('cel_create', { frame: 6, track }))).structuredContent!.layerId as string;
    await ok(call('cel_move', { frame: 6, toFrame: 10, track }));
    for (const layerId of [first, second]) {
      await ok(call('draw_strokes', { layerId, strokes: [{ size: 4, points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }] }));
    }
    await ok(call('cel_delete', { frame: 10, track }));

    expect(snapshot.timeline!.cels).toEqual(faceCels);
    expect(snapshot.timeline!.totalFrames).toBe(24);
    expect(JSON.stringify(snapshot.layers.filter((l) => l.id.startsWith('face')))).toBe(before);
    expect(painted).toEqual([first, second]);
    // The mouth is above the face, so the face cannot cover it.
    expect(snapshot.layers.findIndex((l) => l.id === first)).toBeLessThan(snapshot.layers.findIndex((l) => l.id === 'face-2'));
  });
});

describe('track tools', () => {
  it('fits the tool list in a model context, with a label for each new tool', () => {
    const tools = buildMcpToolDefinitions('link');
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['track_create', 'track_update', 'track_delete']));
    expect(JSON.stringify(tools).length).toBeLessThan(105_000);
    for (const name of ['track_create', 'track_update', 'track_delete']) expect(cursorActions[name], name).toBeTruthy();
  });

  it('works on the main track unless a track is named, whatever the artist has open', async () => {
    const { adapter, call } = setup(withMouth({ activeTrackId: 'track-2' }));
    await ok(call('cel_create', { frame: 3 }));
    expect(adapter.createCel).toHaveBeenLastCalledWith('doc-1', 3, 'main');
    await ok(call('cel_duplicate', { frame: 0, track: 'track-2' }));
    expect(adapter.duplicateCel).toHaveBeenLastCalledWith('doc-1', 0, 'track-2');
    await ok(call('cel_delete', { frame: 1, track: 'track-2' }));
    expect(adapter.deleteCel).toHaveBeenLastCalledWith('doc-1', 0, 'track-2');
  });

  it('says which track has no drawing, and refuses a track that does not exist', async () => {
    const { adapter, call } = setup(withMouth());
    const empty = await call('cel_delete', { frame: 5, track: 'track-2' });
    expect(text(empty)).toMatch(/Frame 5 has no cel on track "Mouth"/);
    for (const tool of ['cel_create', 'cel_hold', 'cel_delete']) {
      const res = await call(tool, { frame: 0, track: 'nope', ...(tool === 'cel_hold' ? { duration: 2 } : {}) });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/no animation track "nope".*Nothing was changed/);
    }
    expect(adapter.createCel).not.toHaveBeenCalled();
    expect(adapter.setTimeline).not.toHaveBeenCalled();
  });

  it('lists each track with its own cels, and keeps a one-track answer as it was', async () => {
    const one = setup();
    const plain = describeTimeline(one.snapshot) as { cels?: unknown[] };
    expect(plain.cels).toEqual([
      { layerId: 'face-1', startFrame: 0, duration: 12 }, { layerId: 'face-2', startFrame: 12, duration: 12 },
    ]);
    expect(plain).not.toHaveProperty('tracks');
    const two = setup(withMouth({ mainTrackName: 'Face' }));
    expect((describeTimeline(two.snapshot) as { tracks?: unknown[] }).tracks).toEqual([
      { id: 'main', name: 'Face', visible: true, cels: plain.cels },
      { id: 'track-2', name: 'Mouth', visible: true, cels: [{ layerId: 'mouth-1', startFrame: 0, duration: 2 }] },
    ]);
    expect(describeTimeline(two.snapshot)).not.toHaveProperty('cels');
  });

  it('gives a new revision when a track changes, not when the artist only opens another one', () => {
    const revision = (timeline: AnimationTimeline) => computeMcpRevision({ ...setup(timeline).snapshot }, 'h');
    const base = revision(withMouth());
    expect(revision(withMouth({ activeTrackId: 'track-2', currentFrame: 4 }))).toBe(base);
    for (const changed of [
      withMouth({ mainTrackName: 'Face' }),
      withMouth({ mainTrackHidden: true }),
      withMouth({ tracks: [{ id: 'track-2', name: 'Lips', cels: { 0: 'mouth-1', 1: 'mouth-1' } }] }),
      withMouth({ tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'mouth-1', 1: 'mouth-1' }, hidden: true }] }),
      withMouth({ tracks: [{ id: 'track-2', name: 'Mouth', cels: { 2: 'mouth-1' } }] }),
    ]) expect(revision(changed)).not.toBe(base);
  });

  it('renames and hides a track, but not the only one', async () => {
    const { snapshot, call } = setup(withMouth());
    await ok(call('track_update', { trackId: 'track-2', name: 'Lips', visible: false }));
    expect(snapshot.timeline!.tracks![0]).toMatchObject({ name: 'Lips', hidden: true });
    await ok(call('track_update', { trackId: 'main', name: 'Face', visible: false }));
    expect(snapshot.timeline).toMatchObject({ mainTrackName: 'Face', mainTrackHidden: true });
    expect((await call('track_update', { trackId: 'main' })).isError).toBe(true);
    const only = await setup().call('track_update', { trackId: 'main', visible: false });
    expect(text(only)).toMatch(/only track.*Nothing was changed/);
  });

  it('deletes a track with its drawings, never the main one or a locked drawing', async () => {
    const { snapshot, call } = setup(withMouth());
    expect(text(await call('track_delete', { trackId: 'main' }))).toMatch(/cannot be deleted.*Nothing was changed/);
    snapshot.layers = snapshot.layers.map((l) => (l.id === 'mouth-1' ? { ...l, locked: true } : l));
    expect(text(await call('track_delete', { trackId: 'track-2' }))).toMatch(/locked.*Nothing was changed/);
    snapshot.layers = snapshot.layers.map((l) => ({ ...l, locked: false }));
    await ok(call('track_delete', { trackId: 'track-2' }));
    expect(snapshot.timeline!.tracks).toBeUndefined();
    expect(snapshot.layers.map((l) => l.id)).toEqual(['face-2', 'face-1', 'layer-bg']);
  });

  it('moves a drawing to another track and puts its layer there', async () => {
    const short = withMouth();
    short.cels = { 0: 'face-1', 1: 'face-1' };
    const { snapshot, call } = setup(short);
    await ok(call('cel_move', { frame: 0, toFrame: 4, track: 'track-2', toTrack: 'main' }));
    expect(snapshot.timeline!.tracks![0].cels).toEqual({});
    expect(snapshot.timeline!.cels).toEqual({ 0: 'face-1', 1: 'face-1', 4: 'mouth-1', 5: 'mouth-1' });
    expect(snapshot.layers.map((l) => l.id)).toEqual(['face-2', 'mouth-1', 'face-1', 'layer-bg']);
    // Frame 13 is inside face-2, so the drawing cannot start there.
    const refused = setup(withMouth());
    const res = await refused.call('cel_move', { frame: 0, toFrame: 13, track: 'track-2', toTrack: 'main' });
    expect(text(res)).toMatch(/would put it on frame 12.*Nothing was changed/);
  });

  it('knows the drawings of every track: they are cels, and a hidden track’s cannot be painted', async () => {
    const hidden = withMouth();
    hidden.tracks![0].hidden = true;
    const { call, painted } = setup(hidden);
    const res = await call('draw_strokes', { layerId: 'mouth-1', strokes: [{ size: 4, points: [{ x: 1, y: 1 }] }] });
    expect(text(res)).toMatch(/hidden animation track.*track_update/);
    expect(painted).toEqual([]);
    expect(text(await call('layer_delete', { layerId: 'mouth-1' }))).toMatch(/animation cel/);
  });

  it('does not shorten past a drawing on any track', async () => {
    const short = withMouth();
    short.cels = { 0: 'face-1' };
    short.tracks![0].cels = { 10: 'mouth-1' };
    const { adapter, call } = setup(short);
    expect(text(await call('timeline_set_length', { frames: 8 }))).toMatch(/Frame 10 still shows a cel/);
    expect(adapter.setTimeline).not.toHaveBeenCalled();
    await ok(call('timeline_set_length', { frames: 11 }));
  });
});
