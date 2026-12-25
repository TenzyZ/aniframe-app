import { describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { textResult, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpToolKit';
import { timelineBatchView, timelineView } from '../liveView/timeline';
import type { LiveViewCall, LiveViewer } from '../liveView/types';

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null, ...extra }) as LayerItem;

const hold = (id: string, from: number, count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [from + i, id]));

const timeline = (cels: Record<number, string>, extra: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  fps: 12,
  totalFrames: 12,
  currentFrame: 0,
  cels,
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#ff0000', nextTint: '#0000ff', opacity: 0.3 },
  isPlaying: false,
  ...extra,
});

const solid = (width: number, height: number, pixel: number[]) => {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set(pixel, i);
  return { width, height, rgba };
};

/** An editor whose pictures differ by which drawings a frame shows. */
function editor(start: AnimationTimeline, { empty = [] as string[], layers = [] as string[] } = {}) {
  const ids = [...new Set([...layers, ...Object.values(start.cels), ...(start.tracks ?? []).flatMap((t) => Object.values(t.cels))])];
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 1920, height: 1080, colorMode: 'color',
    layers: ids.map((id) => layer(id)), activeLayerId: ids[0] ?? '', timeline: start,
  };
  const shade = (frame: number) => {
    const tl = snapshot.timeline!;
    const shown = [tl.cels, ...(tl.tracks ?? []).filter((t) => !t.hidden).map((t) => t.cels)].map((c) => c[frame] ?? '').join('|');
    return [...shown].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 251, 7);
  };
  const renderPreview = vi.fn(async (_doc: string, _size: number, view?: { frame?: number }) => ({
    ...solid(16, 9, [shade(view?.frame ?? 0), 0, 0, 255]), frame: view?.frame ?? 0,
  }));
  const renderLayers = vi.fn(async (_doc: string, wanted: string[], _size: number) =>
    solid(4, 4, [0, 0, 0, wanted.some((id) => empty.includes(id)) ? 0 : 255]));
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    renderPreview,
    setTimeline: vi.fn(),
    selectFrame: vi.fn(),
    selectLayer: vi.fn(),
    groups: { storyboard: { renderLayers } },
  } as unknown as McpEditorAdapter;
  return { adapter, snapshot, renderPreview, renderLayers };
}

type Fake = ReturnType<typeof editor>;

async function run(
  fake: Fake,
  tool: string,
  args: Record<string, unknown>,
  after: AnimationTimeline | null,
  { result = {}, viewer = timelineView as LiveViewer, options = {} as LiveViewCall['options'] } = {}
) {
  const call: LiveViewCall = {
    ctx: { sessionId: 's', requestId: 'r', docId: 'doc-1' },
    tool, args, adapter: fake.adapter, options,
    before: { ...fake.snapshot }, look: 'auto',
  };
  const finish = await viewer(call);
  const rendersBefore = fake.renderPreview.mock.calls.length;
  if (after) {
    fake.snapshot.timeline = after;
    const kept = new Set([...Object.values(after.cels), ...(after.tracks ?? []).flatMap((t) => Object.values(t.cels))]);
    for (const id of kept) if (!fake.snapshot.layers.some((l) => l.id === id)) fake.snapshot.layers.push(layer(id));
  }
  const view = await finish(textResult('done', result));
  expect(fake.adapter.setTimeline).not.toHaveBeenCalled();
  expect(fake.adapter.selectFrame).not.toHaveBeenCalled();
  expect(fake.adapter.selectLayer).not.toHaveBeenCalled();
  return { view: view!, rendersBefore, rendersAfter: fake.renderPreview.mock.calls.length - rendersBefore };
}

const pixel = (image: { width: number; rgba: Uint8Array | Uint8ClampedArray }, x: number, y: number) =>
  [...image.rgba.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];

describe('timelineView', () => {
  const two = () => timeline({ ...hold('a', 0, 2), ...hold('b', 2, 2) });
  const held = () => timeline({ ...hold('a', 0, 6), ...hold('b', 6, 2) });

  it('shows the frames around a longer hold before and after, with what moved', async () => {
    const fake = editor(two());
    const { view, rendersBefore, rendersAfter } = await run(fake, 'cel_hold', { frame: 0, duration: 6 }, held());

    // First and last held frames before and after, and the next drawing's first frame.
    expect(view.meta.frames).toEqual([0, 1, 2, 5, 6]);
    expect(view.meta.before).toEqual(['F0 X2', 'F1 X2', 'F2 X2', 'F5 -', 'F6 -']);
    expect(view.meta.after).toEqual(['F0 X6', 'F1 X6', 'F2 X6', 'F5 X6', 'F6 X2']);
    expect(rendersBefore).toBeLessThanOrEqual(6);
    expect(rendersAfter).toBeLessThanOrEqual(6);
    for (const [, size] of fake.renderPreview.mock.calls) expect(size).toBeLessThanOrEqual(192);
    expect(view.image!.width).toBeLessThanOrEqual(1024);
    // Two rows of five tiles: before above after.
    const [first, third, lower] = [6, 6 + 2 * 198, view.image!.height / 2 + 3];
    expect(pixel(view.image!, first, lower)).toEqual(pixel(view.image!, first, 6));
    expect(pixel(view.image!, third, lower)).not.toEqual(pixel(view.image!, third, 6));
    expect(view.text).toContain('Top row before, bottom row after.');
    expect(view.text).toContain('The drawing at frame 0 held 2; it now starts at frame 0 and holds 6.');
    expect(view.text).toContain('1 later drawing moved 4 frames later.');
  });

  it('keeps six tiles within 1024 px', async () => {
    const fake = editor(timeline({ ...hold('z', 0, 2), ...hold('a', 2, 2), ...hold('b', 4, 2) }));
    const { view } = await run(fake, 'cel_hold', { frame: 2, duration: 5 }, timeline({ ...hold('z', 0, 2), ...hold('a', 2, 5), ...hold('b', 7, 2) }));
    expect((view.meta.frames as number[]).length).toBe(6);
    expect(view.image!.width).toBeLessThanOrEqual(1024);
  });

  it('gives the hold of a drawing that a new cel cut short', async () => {
    const fake = editor(timeline(hold('a', 0, 6)));
    const { view } = await run(fake, 'cel_create', { frame: 3 }, timeline({ ...hold('a', 0, 3), ...hold('n', 3, 3) }),
      { result: { layerId: 'n' } });
    expect(view.text).toContain('New drawing at frame 3 (hold 3).');
    expect(view.text).toContain('The drawing at frame 0 held 6; it now holds 3.');
    expect(view.meta.frames).toEqual(expect.arrayContaining([0, 2, 3, 5]));
  });

  it('sends no picture when the frames and the timing are the same', async () => {
    const before = timeline(hold('a', 0, 4), { tracks: [{ id: 'track-2', name: 'Mouth', cels: hold('m', 0, 4) }] });
    const fake = editor(before);
    const renamed = { ...before, tracks: [{ id: 'track-2', name: 'Lips', cels: before.tracks![0].cels }] };
    const { view } = await run(fake, 'track_update', { trackId: 'track-2', name: 'Lips' }, renamed);
    expect(view.image).toBeNull();
    expect(view.text).toContain('Renamed the track "Mouth" to "Lips".');
    expect(view.text).toContain('no picture');
  });

  it('says which frames a deleted drawing left empty', async () => {
    const fake = editor(two());
    const { view } = await run(fake, 'cel_delete', { frame: 2 }, timeline(hold('a', 0, 2)));
    expect(view.text).toContain('Removed the drawing at frame 2 (hold 2).');
    expect(view.text).toContain('Now empty: frames 2-3.');
  });

  it('shows the last frames of the old and the new length, blank where a frame does not exist', async () => {
    const fake = editor(timeline(hold('a', 0, 12)));
    const { view } = await run(fake, 'timeline_set_length', { frames: 16 }, timeline(hold('a', 0, 12), { totalFrames: 16 }));
    expect(view.meta.frames).toEqual(expect.arrayContaining([11, 15]));
    const at = (view.meta.frames as number[]).indexOf(15);
    expect((view.meta.before as string[])[at]).toBe('F15');
    expect(fake.renderPreview.mock.calls.filter(([, , v]) => v?.frame === 15)).toHaveLength(1);
    expect(view.text).toContain('Length: 12 to 16 frames.');
  });

  it('reports an empty drawing and a missing one, with both frame numbers', async () => {
    const tracks = (cels: Record<number, string>) => [{ id: 'track-2', name: 'Colour', cels }];
    const before = timeline(hold('line', 0, 8), { tracks: tracks(hold('blank', 4, 2)) });
    const fake = editor(before, { empty: ['blank'] });
    const { view } = await run(fake, 'cel_hold', { frame: 4, duration: 3, track: 'track-2' },
      { ...before, tracks: tracks(hold('blank', 4, 3)) });
    expect(view.text.split('\n').slice(1)).toEqual([
      '"Colour" has an empty drawing on frames 4-6 (5-7 in the timeline) while "Track 1" is drawn.',
      '"Colour" has no drawing on frame 3 (4 in the timeline) while "Track 1" is drawn.',
    ]);
    // Each drawing is looked at once, however many frames it holds.
    expect(fake.renderLayers.mock.calls.filter(([, ids]) => ids[0] === 'blank')).toHaveLength(1);
  });

  const six = () => timeline(hold('line', 0, 6), {
    totalFrames: 6,
    tracks: [
      { id: 'track-2', name: 'Rough', cels: hold('rough', 0, 2) },
      { id: 'track-3', name: 'Corrections', cels: hold('fix', 0, 1) },
      { id: 'track-4', name: 'Shade', cels: hold('shade', 3, 3) },
      { id: 'track-5', name: 'Paint', cels: hold('paint', 0, 6) },
      { id: 'track-6', name: 'Colour', cels: { ...hold('c1', 0, 3), 3: 'e1', 4: 'c2', 5: 'e2' } },
      { id: 'track-7', name: 'Notes', cels: {} },
    ],
  });
  const gapsOf = async (start: AnimationTimeline, empty: string[] = []) => {
    const { view } = await run(editor(start, { empty }), 'batch_edit', {}, start, {
      viewer: (call) => timelineBatchView(call, [0, 1, 2, 3, 4, 5]),
    });
    return view.text.split('\n').slice(1);
  };

  it('writes one line per track, empty drawings first, and leaves out an unused track', async () => {
    expect(await gapsOf(six(), ['e1', 'e2'])).toEqual([
      '"Colour" has empty drawings on frames 3, 5 (4, 6 in the timeline) while "Track 1" is drawn.',
      '"Shade" has no drawing on frames 0-2 (1-3 in the timeline) while "Track 1" is drawn.',
      '"Corrections" has no drawing on frames 1-5 (2-6 in the timeline) while "Track 1" is drawn.',
      '"Rough" has no drawing on frames 2-5 (3-6 in the timeline) while "Track 1" is drawn.',
    ]);
  });

  it('names no single track where none is drawn on all the listed frames', async () => {
    const start = timeline(hold('a', 0, 3), {
      totalFrames: 6,
      tracks: [
        { id: 'track-2', name: 'Mouth', cels: hold('b', 3, 3) },
        { id: 'track-3', name: 'Colour', cels: hold('e', 0, 6) },
      ],
    });
    expect(await gapsOf(start, ['e'])).toContain(
      '"Colour" has an empty drawing on frames 0-5 (1-6 in the timeline) while other tracks are drawn.'
    );
  });

  it('lists eight lines and counts the rest', async () => {
    const tracks = Array.from({ length: 10 }, (_, i) => ({ id: `track-${i + 2}`, name: `T${i}`, cels: { 0: `t${i}` } }));
    const lines = await gapsOf(timeline(hold('line', 0, 6), { totalFrames: 6, tracks }));
    expect(lines).toHaveLength(9);
    expect(lines[8]).toBe('And 2 more.');
  });

  it('checks at most 24 frames', async () => {
    const before = timeline(hold('line', 0, 40), {
      totalFrames: 40,
      tracks: [{ id: 'track-2', name: 'Colour', cels: hold('late', 30, 10) }],
    });
    const { view } = await run(editor(before), 'cel_hold', { frame: 0, duration: 40 },
      { ...before, cels: hold('other', 0, 40) });
    expect(view.text).toContain('"Colour" has no drawing on frames 0-22 (1-23 in the timeline) while "Track 1" is drawn.');
  });

  it('skips a hidden track and a timeline with one track', async () => {
    const before = timeline(hold('line', 0, 4), { tracks: [{ id: 'track-2', name: 'Notes', cels: {}, hidden: true }] });
    const hidden = await run(editor(before), 'cel_hold', { frame: 0, duration: 6 }, { ...before, cels: hold('line', 0, 6) });
    expect(hidden.view.text).not.toContain('in the timeline');
    const fake = editor(two());
    const single = await run(fake, 'cel_hold', { frame: 0, duration: 6 }, held());
    expect(single.view.text).not.toContain('in the timeline');
    expect(fake.renderLayers).not.toHaveBeenCalled();
  });

  it('gives the clip length for a new frame rate, without rendering', async () => {
    const fake = editor(two());
    const { view } = await run(fake, 'timeline_set_fps', { fps: 24 }, { ...two(), fps: 24 });
    expect(view.image).toBeNull();
    expect(view.text).toContain('12 fps to 24 fps: the clip of 12 frames lasted 1 s and now lasts 0.5 s.');
    expect(fake.renderPreview).not.toHaveBeenCalled();
  });

  it('shows the current frame with the ghosts onion skin turned on', async () => {
    const before = timeline({ ...hold('a', 0, 2), ...hold('b', 2, 2), ...hold('c', 4, 2) }, { currentFrame: 2 });
    const fake = editor(before);
    const on = { ...before, onionSkin: { ...before.onionSkin, enabled: true } };
    const { view } = await run(fake, 'onion_skin_set', { enabled: true }, on);
    expect(view.text).toContain('Onion skin was off, is now on');
    expect(view.text).toContain('frame 1 (before, tinted #ff0000)');
    expect(view.text).toContain('frame 4 (after, tinted #0000ff)');
    expect(view.image!.width).toBeLessThanOrEqual(512);
    expect(fake.renderLayers.mock.calls.map(([, ids]) => ids[0]).sort()).toEqual(['a', 'c']);
  });

  it('sends only text when onion skin is turned off', async () => {
    const before = timeline(hold('a', 0, 2), { onionSkin: { ...two().onionSkin, enabled: true } });
    const fake = editor(before);
    const off = { ...before, onionSkin: { ...before.onionSkin, enabled: false } };
    const { view } = await run(fake, 'onion_skin_set', { enabled: false }, off);
    expect(view.image).toBeNull();
    expect(view.text).toContain('Onion skin was on, is now off');
  });

  it('keeps the facts when a picture cannot be rendered', async () => {
    const fake = editor(two());
    fake.renderPreview.mockResolvedValue(null as never);
    const { view } = await run(fake, 'cel_hold', { frame: 0, duration: 6 }, held());
    expect(view.image).toBeNull();
    expect(view.text).toContain('holds 6');
    expect(view.text).toContain('could not be rendered');
  });

  it('shows nothing once access is turned off or another document is in front', async () => {
    let revoked = false;
    const fake = editor(two());
    const off = await run(fake, 'cel_hold', { frame: 0, duration: 6 }, held(), { options: { isRevoked: () => revoked } });
    expect(off.view).not.toBeNull();
    revoked = true;
    const gone = await run(fake, 'cel_hold', { frame: 0, duration: 6 }, held(), { options: { isRevoked: () => revoked } });
    expect(gone.view).toBeNull();
    expect(gone.rendersBefore).toBe(off.rendersBefore + off.rendersAfter);

    const other = editor(two());
    other.adapter.getActiveDocId = () => 'doc-2';
    const elsewhere = await run(other, 'cel_hold', { frame: 0, duration: 6 }, held());
    expect(elsewhere.view).toBeNull();
    expect(other.renderPreview).not.toHaveBeenCalled();
  });

  it('names a new and a deleted track', async () => {
    const before = timeline(hold('a', 0, 4));
    const added = await run(editor(before), 'track_create', { name: 'Mouth' },
      { ...before, tracks: [{ id: 'track-2', name: 'Mouth', cels: {} }] }, { result: { trackId: 'track-2' } });
    expect(added.view.text).toContain('Added the empty track "Mouth".');
    expect(added.view.text).not.toContain('in the timeline');

    const full = { ...before, tracks: [{ id: 'track-2', name: 'Mouth', cels: hold('m', 0, 4) }] };
    const removed = await run(editor(full), 'track_delete', { trackId: 'track-2' }, before);
    expect(removed.view.text).toContain('Deleted the track "Mouth" and its 1 drawing.');
    expect(removed.view.image).not.toBeNull();
  });
});

describe('timelineBatchView', () => {
  it('shows the frames next to the named ones too, and says a new frame rate', async () => {
    const before = timeline(hold('a', 0, 2));
    const fake = editor(before);
    const { view } = await run(fake, 'batch_edit', {}, { ...before, cels: hold('a', 0, 6), fps: 24 }, {
      viewer: (call) => timelineBatchView(call, [0]),
    });
    expect(view.meta.frames).toEqual([0, 1]);
    expect(view.text).toContain('Playback: 12 to 24 fps.');
  });

  it('shows the frames the steps name, at most six, with what changed', async () => {
    const before = timeline(hold('a', 0, 2));
    const fake = editor(before);
    const after = timeline({ ...hold('a', 0, 2), ...hold('b', 2, 2), ...hold('c', 4, 2) });
    const { view, rendersBefore, rendersAfter } = await run(fake, 'batch_edit', {}, after, {
      viewer: (call) => timelineBatchView(call, [2, 4, 6, 8, 9, 10, 11]),
    });
    expect((view.meta.frames as number[]).length).toBe(6);
    expect(view.meta.frames).toEqual(expect.arrayContaining([2, 4]));
    expect(rendersBefore).toBeLessThanOrEqual(6);
    expect(rendersAfter).toBeLessThanOrEqual(6);
    expect(view.text).toContain('New drawing at frame 2 (hold 2).');
    expect(view.text).toContain('New drawing at frame 4 (hold 2).');
  });
});
