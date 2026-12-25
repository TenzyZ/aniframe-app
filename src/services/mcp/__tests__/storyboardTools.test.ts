import { describe, expect, it, vi } from 'vitest';
import { unzlibSync } from 'fflate';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { getToolSchema } from '../mcpCatalog';
import { validateAgainstSchema } from '../mcpSchema';
import type { StoryboardAdapter, StoryboardExtras, StoryboardLayerSpec } from '../tools/storyboard';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null, ...extra }) as LayerItem;

const timeline = (cels: Record<number, string>, extra: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  fps: 12,
  totalFrames: 24,
  currentFrame: 0,
  cels,
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
  isPlaying: false,
  loop: true,
  ...extra,
});

const hold = (id: string, from: number, count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [from + i, id]));

/** An editor whose history moves like the real one: one entry per recorded edit. */
function setup(snap: Partial<McpEditorSnapshot> = {}, { artwork = false, historyFull = false } = {}) {
  // A full history of ten entries, or a short one still growing.
  let index = historyFull ? 9 : 1;
  let entry = 1;
  const record = () => {
    entry++;
    if (!historyFull) index++;
  };
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 1920, height: 1080, colorMode: 'color',
    layers: [layer('art'), layer('layer-bg', { locked: true })], activeLayerId: 'art', timeline: null, ...snap,
  };
  const storyboard = {
    addLayers: vi.fn(async (_docId: string, specs: StoryboardLayerSpec[], extras?: StoryboardExtras) => {
      record();
      const ids = specs.map((_, i) => `new-${i}`);
      if (extras?.timing) snapshot.timeline = extras.timing(ids);
      return ids;
    }),
    hasArtwork: vi.fn(async () => artwork),
    renderLayers: vi.fn(async () => ({ width: 4, height: 2, rgba: new Uint8Array(32).fill(255) })),
  } satisfies StoryboardAdapter;
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${index}:e${entry}`,
    getHistoryPosition: async (_docId: string, id: string) => {
      const at = index - (entry - Number(id.slice(1)));
      return at >= 0 ? at : null;
    },
    getBusyReason: async () => null,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    isLayerEffectivelyVisible: () => true,
    afterAgentEdit: vi.fn(),
    selectLayer: vi.fn(),
    selectFrame: vi.fn(async () => ({ activeLayerId: 'x' })),
    setTimeline: vi.fn(async (_docId: string, next: AnimationTimeline) => {
      snapshot.timeline = next;
      record();
    }),
    undoTo: vi.fn(async (_docId: string, target: number) => {
      index = target;
    }),
    renderPreview: vi.fn(async (_docId: string, _size: number, view?: { frame?: number }) => ({
      width: 4, height: 2, rgba: new Uint8Array(32).fill(255), frame: view?.frame ?? 0,
    })),
    groups: { storyboard },
  } as unknown as McpEditorAdapter;
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const create = async (args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, 'storyboard_create', { expectedRevision: await revision(), ...args }, adapter);
  return { adapter, storyboard, snapshot, create, revision, position: () => index };
}

const panels = (count: number, extra: Record<string, unknown> = {}) => Array.from({ length: count }, () => ({ ...extra }));
const data = (res: { structuredContent?: unknown }) => res.structuredContent as Record<string, any>;

describe('storyboard_create sheet', () => {
  it('lays out 24 panels with a folder, notes and drawing layer each, in one undo step', async () => {
    const { create, storyboard, adapter, revision, position } = setup();
    const res = await create({ panels: panels(24, { camera: 'Wide', action: 'She runs', frames: 48 }) });
    expect(res.isError).toBeFalsy();
    const specs = storyboard.addLayers.mock.calls[0][1];
    expect(specs).toHaveLength(1 + 24 * 3 + 1);
    expect(specs[0]).toMatchObject({ kind: 'folder', name: 'Storyboard' });
    expect(specs[1]).toMatchObject({ kind: 'folder', name: 'Panel 1', parent: 0 });
    expect(specs[2]).toMatchObject({ kind: 'text', parent: 1 });
    expect(specs[2].text!.text).toBe('Panel 1 · 48 frames\nCamera: Wide\nAction: She runs');
    expect(specs[3]).toMatchObject({ kind: 'raster', name: 'Panel 1 drawing', parent: 1 });
    expect(specs[specs.length - 1]).toMatchObject({ kind: 'raster', name: 'Storyboard page', parent: 0 });
    // The layers, the page and the notes go in together, so Undo and Redo keep them together.
    expect(storyboard.addLayers).toHaveBeenCalledTimes(1);
    expect(specs[specs.length - 1].picture).toMatchObject({ width: 1920, height: 1080 });
    expect(storyboard.hasArtwork).not.toHaveBeenCalled();
    expect(position()).toBe(2);

    const out = data(res);
    expect(out.panels).toHaveLength(24);
    expect(out.layerId).toBe('new-3');
    for (const panel of out.panels) {
      const { x, y, width, height } = panel.picture;
      expect(width / height).toBeCloseTo(16 / 9, 1);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y + height).toBeLessThanOrEqual(1080);
      expect(x + width).toBeLessThanOrEqual(1920);
    }
    expect(adapter.selectLayer).toHaveBeenCalledWith('doc-1', 'new-3');

    const undone = await dispatchMcpTool(ctx, 'agent_undo', { expectedRevision: await revision() }, adapter);
    expect(undone.isError).toBeFalsy();
    expect(position()).toBe(1);
  });

  it('takes its step back when the history is full and the position stands still', async () => {
    const { create, adapter, revision, position } = setup({}, { historyFull: true });
    await create({ panels: panels(2) });
    expect(position()).toBe(9);
    await dispatchMcpTool(ctx, 'agent_undo', { expectedRevision: await revision() }, adapter);
    expect(adapter.undoTo).toHaveBeenCalledWith('doc-1', 8, expect.anything());
  });

  it('refuses what does not apply and says what to do', async () => {
    const drawing = setup();
    expect(data(await drawing.create({ panels: panels(1), layout: 'animatic' })).error).toMatch(/canvas_new with mode animation/);
    expect(data(await drawing.create({ panels: panels(1), showNotes: true })).error).toMatch(/showNotes/);
    const animation = setup({ timeline: timeline(hold('art', 0, 24)) });
    expect(data(await animation.create({ panels: panels(1), layout: 'sheet' })).error).toMatch(/needs a drawing canvas/);
    const tiny = setup({ width: 60, height: 60 });
    expect(data(await tiny.create({ panels: panels(24) })).error).toMatch(/do not fit/);
    const huge = setup({ width: 10000 });
    expect(data(await huge.create({ panels: panels(1) })).error).toMatch(/canvas_resize/);
    for (const s of [drawing, animation, tiny, huge]) expect(s.storyboard.addLayers).not.toHaveBeenCalled();
    const schema = getToolSchema('storyboard_create')!;
    expect(validateAgainstSchema({ expectedRevision: 'r', panels: panels(25) }, schema)).toMatch(/at most 24/);
  });
});

describe('storyboard_create animatic', () => {
  const empty = () => setup({ width: 1280, height: 720, timeline: timeline(hold('art', 0, 24)) });

  it('makes one cel per panel held for its length, reusing the empty first cel', async () => {
    const { create, storyboard, adapter, position } = empty();
    const res = await create({ panels: [{ frames: 6, action: 'Jump' }, { frames: 30, shot: 'C02' }, {}] });
    expect(res.isError).toBeFalsy();
    expect(storyboard.addLayers.mock.calls[0][1]).toEqual([
      { kind: 'cel', name: '', frame: 6 },
      { kind: 'cel', name: '', frame: 36 },
    ]);
    expect(adapter.setTimeline).not.toHaveBeenCalled();
    const next = storyboard.addLayers.mock.calls[0][2]!.timing!(['new-0', 'new-1']);
    expect(next.totalFrames).toBe(48);
    expect([next.cels[0], next.cels[5], next.cels[6], next.cels[35], next.cels[36], next.cels[47]]).toEqual([
      'art', 'art', 'new-0', 'new-0', 'new-1', 'new-1',
    ]);
    expect(data(res).panels[1]).toMatchObject({
      shot: 'C02', layerId: 'new-0', startFrame: 6, endFrame: 35, picture: { x: 0, y: 0, width: 1280, height: 720 },
    });
    expect(data(res).panels[0].action).toBe('Jump');
    expect(position()).toBe(2);
  });

  it('writes the notes on the cels in the same step as the timing', async () => {
    const { create, storyboard, adapter, revision, position } = empty();
    const res = await create({ panels: [{ action: 'Jump' }, { action: 'Land' }], showNotes: true, aspect: '1:1' });
    expect(res.isError).toBeFalsy();
    expect(data(res).panels[0].picture).toEqual({ x: 280, y: 0, width: 720, height: 720 });
    expect(storyboard.addLayers.mock.calls[0][1][0].text?.text).toContain('Land');
    expect(storyboard.addLayers.mock.calls[0][2]!.notes).toMatchObject({ layerId: 'art' });
    expect(position()).toBe(2);
    await dispatchMcpTool(ctx, 'agent_undo', { expectedRevision: await revision() }, adapter);
    expect(position()).toBe(1);
  });

  it('refuses too many frames and an animation that already has drawings', async () => {
    const long = empty();
    expect(data(await long.create({ panels: panels(24, { frames: 21 }) })).error).toMatch(/504 frames.*480.*timeline_set_fps/);
    const drawn = setup({ timeline: timeline(hold('art', 0, 24)) }, { artwork: true });
    expect(data(await drawn.create({ panels: panels(2) })).error).toMatch(/already has drawings/);
    const cels = setup({ timeline: timeline({ ...hold('art', 0, 12), ...hold('b', 12, 12) }), layers: [layer('art'), layer('b')] });
    expect(data(await cels.create({ panels: panels(2) })).error).toMatch(/already has drawings/);
    const locked = setup({ timeline: timeline(hold('art', 0, 24)), layers: [layer('art', { locked: true })] });
    expect(data(await locked.create({ panels: panels(2) })).error).toMatch(/locked or hidden/);
    const tracked = setup({
      timeline: timeline(hold('art', 0, 24), { tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'm' } }] }),
      layers: [layer('art'), layer('m')],
    });
    expect(data(await tracked.create({ panels: panels(2) })).error).toMatch(/already has drawings/);
    for (const s of [long, drawn, cels, locked, tracked]) expect(s.storyboard.addLayers).not.toHaveBeenCalled();
  });
});

describe('animation_preview', () => {
  const cels = { ...hold('a', 0, 4), ...hold('b', 4, 2), ...hold('c', 8, 4) };
  const animated = (extra: Partial<AnimationTimeline> = {}) =>
    setup({ layers: [layer('a'), layer('b'), layer('c')], timeline: timeline(cels, { totalFrames: 12, ...extra }) });
  const png = (res: Awaited<ReturnType<typeof dispatchMcpTool>>) => {
    const image = res.content[0] as { data: string; mimeType: string };
    const bytes = Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    return { width: view.getUint32(16), height: view.getUint32(20), bytes, unzlib: unzlibSync };
  };

  it('tiles one frame per cel with its hold, without changing anything', async () => {
    const { adapter, position } = animated();
    const res = await dispatchMcpTool(ctx, 'animation_preview', {}, adapter);
    expect(res.isError).toBeFalsy();
    expect(data(res).tiles).toEqual([{ frame: 0, hold: 4 }, { frame: 4, hold: 2 }, { frame: 8, hold: 4 }]);
    const out = png(res);
    expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(1024);
    expect(out.width).toBe(data(res).width);
    expect(position()).toBe(1);
    const chosen = await dispatchMcpTool(ctx, 'animation_preview', { frames: [6, 1] }, adapter);
    expect(data(chosen).tiles).toEqual([{ frame: 6, hold: 0 }, { frame: 1, hold: 4 }]);
  });

  it('picks at most 24 cels evenly and says so', async () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i, `l${i}`]));
    const s = setup({ layers: Array.from({ length: 40 }, (_, i) => layer(`l${i}`)), timeline: timeline(many, { totalFrames: 40 }) });
    const res = await dispatchMcpTool(ctx, 'animation_preview', {}, s.adapter);
    const frames = data(res).tiles.map((tile: { frame: number }) => tile.frame);
    expect(frames).toHaveLength(24);
    expect([frames[0], frames[23]]).toEqual([0, 39]);
    expect((res.content[1] as { text: string }).text).toMatch(/16 cel\(s\) are left out/);
  });

  const withMouth = (extra: Partial<AnimationTimeline> = {}) => setup({
    layers: ['m', 'o', 'a', 'b', 'c'].map((id) => layer(id)),
    timeline: timeline(cels, { totalFrames: 12, tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'm', 1: 'm', 2: 'o', 3: 'o' } }], ...extra }),
  });

  it('tiles one frame per distinct combination of the tracks', async () => {
    const res = await dispatchMcpTool(ctx, 'animation_preview', {}, withMouth().adapter);
    // a+m, a+o, b, gap (frames 6 and 7 are empty), c.
    expect(data(res).tiles).toEqual([{ frame: 0, hold: 2 }, { frame: 2, hold: 2 }, { frame: 4, hold: 2 }, { frame: 8, hold: 4 }]);
  });

  it('ghosts the drawings of the track it is asked about', async () => {
    const { adapter, storyboard } = withMouth();
    const res = await dispatchMcpTool(ctx, 'animation_preview', { mode: 'onion', frame: 2, track: 'track-2' }, adapter);
    expect(data(res)).toMatchObject({ frame: 2, before: 0, after: null });
    expect(storyboard.renderLayers.mock.calls.map((c) => (c as unknown[])[1])).toEqual([['m']]);
    const unknown = await dispatchMcpTool(ctx, 'animation_preview', { mode: 'onion', track: 'x' }, adapter);
    expect(data(unknown).error).toMatch(/no animation track "x"/);
  });

  it('ghosts the drawings around a frame', async () => {
    const { adapter, storyboard } = animated({ currentFrame: 5 });
    const res = await dispatchMcpTool(ctx, 'animation_preview', { mode: 'onion' }, adapter);
    expect(data(res)).toMatchObject({ frame: 5, before: 0, after: 8 });
    expect(storyboard.renderLayers.mock.calls.map((c) => (c as unknown[])[1])).toEqual([['a'], ['c']]);
    const first = await dispatchMcpTool(ctx, 'animation_preview', { mode: 'onion', frame: 0 }, adapter);
    expect(data(first)).toMatchObject({ before: null, after: 4 });
  });

  it('refuses frames off the timeline, mixed modes and drawings', async () => {
    const { adapter } = animated();
    const error = async (args: Record<string, unknown>) => data(await dispatchMcpTool(ctx, 'animation_preview', args, adapter)).error;
    expect(await error({ frames: [12] })).toMatch(/12 frames/);
    expect(await error({ mode: 'onion', frames: [1] })).toMatch(/give frame/);
    expect(await error({ frame: 1 })).toMatch(/give frames/);
    const alone = setup({ layers: [layer('a')], timeline: timeline(hold('a', 0, 24)) });
    expect(data(await dispatchMcpTool(ctx, 'animation_preview', { mode: 'onion' }, alone.adapter)).error).toMatch(/no other drawing/);
    expect(data(await dispatchMcpTool(ctx, 'animation_preview', {}, setup().adapter)).error).toMatch(/no animation timeline/);
  });
});
