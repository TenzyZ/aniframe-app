import { describe, expect, it } from 'vitest';
import {
  addAnimationTrack,
  buildCelVisibilityOverrides,
  createDefaultAnimationTimeline,
  deleteAnimationTrack,
  editAnimationTrack,
  findFrameAtOrAfter,
  findTrackOfLayer,
  getActiveTrackId,
  getAutoCelFrame,
  getCelInsertAvailability,
  getCelPlacement,
  insertLayerForCel,
  isStrokeBlockedByHiddenTrack,
  getDrawingStartFrames,
  getOnionSkinFrames,
  getShownCelIds,
  getTimelineCelIds,
  getTrackLayerChange,
  listAnimationTracks,
  MAIN_TRACK_ID,
  MAX_ANIMATION_TRACKS,
  moveCelSpan,
  moveCelToTrack,
  putTrackView,
  persistedAnimationTimeline,
  removeCelSpanAtFrame,
  sanitizeLoadedAnimationTimeline,
  setActiveTrack,
  setCelSpanDuration,
  insertCelAtPlayhead,
  trackView,
  updateAnimationTrack,
} from '../animationEngine';
import { sanitizeAnimationTimeline } from '../collabSyncUtils';
import type { AnimationTimeline, LayerItem } from '../../types/editor';

const layer = (id: string, parentId: string | null = null): LayerItem => ({
  id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal',
  locked: false, collapsed: false, parentId,
});

const base = (patch: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  ...createDefaultAnimationTimeline(), totalFrames: 12, cels: {}, ...patch,
});

/** A face held for all eight frames and a mouth that changes at 2 and 5, with a gap from 6. */
const faceAndMouth = (patch: Partial<AnimationTimeline> = {}): AnimationTimeline => base({
  totalFrames: 8,
  cels: { 0: 'face', 1: 'face', 2: 'face', 3: 'face', 4: 'face', 5: 'face', 6: 'face', 7: 'face' },
  tracks: [{ id: 'mouth', name: 'Mouth', cels: { 0: 'a', 1: 'a', 2: 'o', 3: 'o', 4: 'o', 5: 'a' } }],
  ...patch,
});

describe('animation tracks: loading and saving', () => {
  it('writes a one-track project byte for byte as before', () => {
    const stored = '{"fps":24,"totalFrames":12,"currentFrame":3,"cels":{"0":"a","4":"b"},'
      + '"onionSkin":{"enabled":true,"prevFrames":2,"nextFrames":2,"prevTint":"#00bcd4","nextTint":"#ec4899","opacity":0.35},'
      + '"isPlaying":false,"loop":true}';
    for (const extra of [{}, { tracks: [] }, { activeTrackId: 'gone' }, { mainTrackHidden: true }]) {
      const loaded = sanitizeLoadedAnimationTimeline({ ...JSON.parse(stored), ...extra });
      expect(JSON.stringify(persistedAnimationTimeline(loaded))).toBe(stored);
    }
  });

  it('keeps extra tracks, their names, hidden state and the active track', () => {
    const timeline = faceAndMouth({ mainTrackName: 'Face', activeTrackId: 'mouth' });
    timeline.tracks![0].hidden = true;
    expect(sanitizeLoadedAnimationTimeline(JSON.parse(JSON.stringify(timeline)))).toEqual(timeline);
  });

  it('repairs duplicate IDs, a layer in two tracks and a missing active track without losing drawings', () => {
    const loaded = sanitizeLoadedAnimationTimeline({
      ...base({ totalFrames: 4, cels: { 0: 'face' } }),
      activeTrackId: 'nowhere',
      tracks: [
        { id: 'main', name: 'Mouth', cels: { 0: 'a', 9: 'late' } },
        { id: 'eyes', name: 'Eyes', cels: { 0: 'face', 1: 'e' } },
        { id: 'eyes', name: '  ', cels: { 0: 'a', 2: 'b' } },
        null,
      ] as never,
    })!;
    const tracks = listAnimationTracks(loaded);
    expect(new Set(tracks.map((track) => track.id)).size).toBe(4);
    expect(tracks.map((track) => track.cels)).toEqual([
      { 0: 'face' }, { 0: 'a', 9: 'late' }, { 1: 'e' }, { 2: 'b' },
    ]);
    expect(tracks[3].name).toBeTruthy();
    expect(loaded.totalFrames).toBe(4);
    expect(getActiveTrackId(loaded)).toBe(MAIN_TRACK_ID);
    expect('activeTrackId' in loaded).toBe(false);
  });
});

describe('animation tracks: what a frame shows', () => {
  it('shows one drawing per visible track, and a hidden track none', () => {
    const timeline = faceAndMouth();
    expect(getShownCelIds(timeline, 2)).toEqual(['face', 'o']);
    expect(getShownCelIds(timeline, 6)).toEqual(['face']);
    expect(buildCelVisibilityOverrides(timeline, 2)).toEqual({ face: true, a: false, o: true });
    const hidden = updateAnimationTrack(timeline, 'mouth', { hidden: true });
    expect(getShownCelIds(hidden, 2)).toEqual(['face']);
    expect(buildCelVisibilityOverrides(hidden, 2)).toEqual({ face: true, a: false, o: false });
    expect(getTimelineCelIds(hidden).sort()).toEqual(['a', 'face', 'o']);
    expect(findTrackOfLayer(timeline, 'o')).toBe('mouth');
    expect(findTrackOfLayer(timeline, 'face')).toBe(MAIN_TRACK_ID);
    expect(findTrackOfLayer(timeline, 'none')).toBeNull();
  });

  it('gives one picture for each distinct combination of drawings', () => {
    // face+a at 0, face+o at 2, face+a again at 5, face alone at 6.
    expect(getDrawingStartFrames(faceAndMouth())).toEqual([0, 2, 6]);
    expect(getDrawingStartFrames(faceAndMouth({ tracks: undefined }))).toEqual([0]);
    expect(getDrawingStartFrames(base({ cels: { 1: 'a', 3: 'b' } }))).toEqual([1, 3]);
  });

  it('only offers insertion commands where the active track has a drawing', () => {
    const gap = faceAndMouth({ currentFrame: 6, activeTrackId: 'mouth' });
    expect(getCelInsertAvailability(gap, 6).hasTargetSpan).toBe(false);
    expect(getCelInsertAvailability(setActiveTrack(gap, 'main'), 6).hasTargetSpan).toBe(true);
  });

  it('never asks the native pen to create a drawing on a hidden track', () => {
    const timeline = faceAndMouth({ currentFrame: 6, activeTrackId: 'mouth' });
    const ids = new Set(['a', 'o', 'face']);
    expect(getAutoCelFrame(updateAnimationTrack(timeline, 'mouth', { hidden: true }), ids)).toBeNull();
    expect(getAutoCelFrame(timeline, ids)).toBe(6);
    expect(getAutoCelFrame({ ...timeline, isPlaying: true }, ids)).toBeNull();
    expect(getAutoCelFrame({ ...timeline, currentFrame: 1 }, ids)).toBeNull();
    expect(getAutoCelFrame({ ...timeline, currentFrame: 1, mainTrackHidden: true }, new Set())).toBe(1);
    expect(getAutoCelFrame({ ...timeline, activeTrackId: 'main', mainTrackHidden: true }, new Set())).toBeNull();
  });

  it('ghosts only the active track', () => {
    const timeline = faceAndMouth({ currentFrame: 2, activeTrackId: 'mouth' });
    expect(getOnionSkinFrames(timeline).map((ghost) => ghost.layerId)).toEqual(['a']);
    expect(getOnionSkinFrames({ ...timeline, activeTrackId: undefined })).toEqual([]);
    expect(getOnionSkinFrames(updateAnimationTrack(timeline, 'mouth', { hidden: true }))).toEqual([]);
  });
});

describe('animation tracks: editing', () => {
  it('never moves another track, and grows the length for all', () => {
    const timeline = faceAndMouth();
    const face = { ...timeline.cels };
    const edits = [
      (view: AnimationTimeline) => setCelSpanDuration(view, 0, 9),
      (view: AnimationTimeline) => moveCelSpan(view, 0, 8),
      (view: AnimationTimeline) => insertCelAtPlayhead(view, 2, 'new')!.timeline,
      (view: AnimationTimeline) => removeCelSpanAtFrame(view, 2),
    ];
    for (const edit of edits) {
      const next = editAnimationTrack(timeline, 'mouth', edit);
      expect(next.cels).toEqual(face);
      expect(next.tracks![0].cels).not.toEqual(timeline.tracks![0].cels);
    }
    expect(editAnimationTrack(timeline, 'mouth', (view) => setCelSpanDuration(view, 0, 9)).totalFrames).toBeGreaterThan(8);
    expect(trackView(timeline, 'mouth').cels).toBe(timeline.tracks![0].cels);
    expect(editAnimationTrack(timeline, 'mouth', (view) => view)).toBe(timeline);
    expect(findFrameAtOrAfter(timeline, 7)).toBe(7);
    expect(findFrameAtOrAfter({ ...timeline, cels: {} }, 6)).toBeNull();
    expect(findFrameAtOrAfter({ ...timeline, cels: {} }, 5)).toBe(5);
  });

  it('leaves the tracks as they were when only the playhead or a setting changes', () => {
    const timeline = faceAndMouth({ activeTrackId: 'mouth' });
    const stepped = putTrackView(timeline, 'mouth', { ...trackView(timeline), currentFrame: 3 });
    expect(stepped.tracks).toBe(timeline.tracks);
    expect(stepped.cels).toBe(timeline.cels);
    expect(stepped.currentFrame).toBe(3);
  });

  it('adds, renames, hides and deletes tracks, and writes nothing extra once they are gone', () => {
    const start = base({ cels: { 0: 'face' } });
    const added = addAnimationTrack(start, 'Mouth')!;
    expect(added.timeline.tracks).toEqual([{ id: added.trackId, name: 'Mouth', cels: {} }]);
    expect(added.timeline.cels).toBe(start.cels);
    const renamed = updateAnimationTrack(updateAnimationTrack(added.timeline, added.trackId, { name: 'Lips' }), MAIN_TRACK_ID, { name: 'Face' });
    expect(listAnimationTracks(renamed).map((track) => track.name)).toEqual(['Face', 'Lips']);
    const hidden = updateAnimationTrack(renamed, MAIN_TRACK_ID, { hidden: true });
    expect(hidden.mainTrackHidden).toBe(true);
    const drawn = editAnimationTrack(setActiveTrack(hidden, added.trackId), added.trackId, (view) => ({ ...view, cels: { 0: 'a', 1: 'a', 2: 'o' } }));
    const deleted = deleteAnimationTrack(drawn, added.trackId)!;
    expect(deleted.layerIds).toEqual(['a', 'o']);
    expect(Object.keys(deleted.timeline).sort()).toEqual(
      ['cels', 'currentFrame', 'fps', 'isPlaying', 'loop', 'mainTrackName', 'onionSkin', 'totalFrames']
    );
    expect(deleteAnimationTrack(drawn, MAIN_TRACK_ID)).toBeNull();
    expect(deleteAnimationTrack(drawn, 'nowhere')).toBeNull();
    expect(updateAnimationTrack(start, MAIN_TRACK_ID, { hidden: true })).toBe(start);
  });

  it('stops at 32 tracks', () => {
    let timeline = base();
    for (let i = 1; i < MAX_ANIMATION_TRACKS; i++) timeline = addAnimationTrack(timeline, `T${i}`)!.timeline;
    expect(listAnimationTracks(timeline)).toHaveLength(32);
    expect(new Set(listAnimationTracks(timeline).map((track) => track.id)).size).toBe(32);
    expect(addAnimationTrack(timeline, 'one more')).toBeNull();
  });

  it('moves a drawing to another track without touching the rest of either', () => {
    const timeline = faceAndMouth({ tracks: [
      { id: 'mouth', name: 'Mouth', cels: { 0: 'a', 1: 'a' } },
      { id: 'eyes', name: 'Eyes', cels: { 0: 'e' } },
    ] });
    const moved = moveCelToTrack(timeline, 'mouth', 0, 'eyes', 4)!;
    expect(moved.tracks!.map((track) => track.cels)).toEqual([{}, { 0: 'e', 4: 'a', 5: 'a' }]);
    expect(moved.cels).toEqual(timeline.cels);
    // Onto an occupied frame the drawing there is pushed later, never replaced.
    expect(moveCelToTrack(timeline, 'mouth', 0, 'eyes', 0)!.tracks![1].cels).toEqual({ 0: 'a', 1: 'a', 2: 'e' });
    expect(moveCelToTrack(timeline, 'mouth', 7, 'eyes', 0)).toBeNull();
  });
});

describe('animation tracks: stacking', () => {
  // Top of the layer list first.
  const layers = [layer('paper-note'), layer('o', 'folder'), layer('a', 'folder'), layer('face'), layer('layer-bg')];

  it('keeps a new drawing on top with one track', () => {
    expect(getCelPlacement(base({ cels: { 0: 'face' } }), MAIN_TRACK_ID, 4, layers)).toEqual({ index: 0, parentId: null });
  });

  it('puts a drawing right above its track, and a new track above the tracks before it', () => {
    const timeline = faceAndMouth();
    // Frame 3 is nearest the drawing "o", frame 0 nearest "a".
    expect(getCelPlacement(timeline, 'mouth', 3, layers)).toEqual({ index: 1, parentId: 'folder' });
    expect(getCelPlacement(timeline, 'mouth', 0, layers)).toEqual({ index: 2, parentId: 'folder' });
    expect(getCelPlacement(timeline, MAIN_TRACK_ID, 3, layers)).toEqual({ index: 3, parentId: null });
    const added = addAnimationTrack(timeline, 'Eyes')!;
    expect(getCelPlacement(added.timeline, added.trackId, 0, layers)).toEqual({ index: 1, parentId: 'folder' });
  });

  it('places the first face below an existing mouth even when all earlier tracks are empty', () => {
    const timeline = { ...faceAndMouth(), cels: {} };
    expect(getCelPlacement(timeline, MAIN_TRACK_ID, 0, layers)).toEqual({ index: 3, parentId: 'folder' });
    expect(insertLayerForCel(timeline, MAIN_TRACK_ID, 0, layers, layer('first'))[3].id).toBe('first');
  });

  it('inserts a drawing, or restacks one that changed track, at that place', () => {
    const timeline = faceAndMouth();
    const ids = (list: LayerItem[]) => list.map((item) => item.id);
    const added = insertLayerForCel(timeline, 'mouth', 3, layers, layer('new'));
    expect(ids(added)).toEqual(['paper-note', 'new', 'o', 'a', 'face', 'layer-bg']);
    expect(added[1].parentId).toBe('folder');
    // "a" moves to the face track: it goes right above the face's drawing, out of the folder.
    const moved = insertLayerForCel(timeline, MAIN_TRACK_ID, 3, layers, layers[2]);
    expect(ids(moved)).toEqual(['paper-note', 'o', 'a', 'face', 'layer-bg']);
    expect(moved[2].parentId).toBeNull();
  });
});

describe('animation tracks: what an edit does to the layers', () => {
  const layers = [layer('o'), layer('a'), layer('face'), layer('layer-bg')];
  const ids = (list: LayerItem[] | null) => list?.map((item) => item.id) ?? null;

  it('removes a deleted track\'s drawings and nothing else', () => {
    const before = faceAndMouth();
    const deleted = deleteAnimationTrack(before, 'mouth')!.timeline;
    expect(ids(getTrackLayerChange(before, deleted, layers))).toEqual(['face', 'layer-bg']);
  });

  it('restacks a drawing that changed track', () => {
    const before = faceAndMouth();
    const moved = moveCelToTrack(before, 'mouth', 0, MAIN_TRACK_ID, 8)!;
    expect(ids(getTrackLayerChange(before, moved, layers))).toEqual(['o', 'a', 'face', 'layer-bg']);
    const eyes = addAnimationTrack(before, 'Eyes')!;
    expect(ids(getTrackLayerChange(eyes.timeline, moveCelToTrack(eyes.timeline, 'mouth', 0, eyes.trackId, 0)!, layers)))
      .toEqual(['a', 'o', 'face', 'layer-bg']);
  });

  it('does not look through the drawings when only the playhead moved', () => {
    let reads = 0;
    const watched = (cels: Record<number, string>) => new Proxy(cels, {
      get: (target, key, receiver) => { reads++; return Reflect.get(target, key, receiver); },
      ownKeys: (target) => { reads++; return Reflect.ownKeys(target); },
    });
    const before = faceAndMouth();
    before.cels = watched(before.cels);
    expect(getTrackLayerChange(before, { ...before, currentFrame: 1 }, layers)).toBeNull();
    expect(reads).toBe(0);
  });

  it('leaves the layers alone for any other edit', () => {
    const before = faceAndMouth();
    for (const after of [
      updateAnimationTrack(before, 'mouth', { name: 'Lips', hidden: true }),
      addAnimationTrack(before, 'Eyes')!.timeline,
      editAnimationTrack(before, 'mouth', (view) => removeCelSpanAtFrame(view, 2)),
    ]) expect(getTrackLayerChange(before, after, layers)).toBeNull();
  });
});

describe('animation tracks: collaboration', () => {
  it('keeps the tracks a peer sends', () => {
    const timeline = faceAndMouth({ mainTrackName: 'Face', activeTrackId: 'mouth' });
    expect(sanitizeAnimationTimeline(JSON.parse(JSON.stringify(timeline)))).toMatchObject({
      cels: timeline.cels, tracks: timeline.tracks, mainTrackName: 'Face', activeTrackId: 'mouth',
    });
    expect(sanitizeAnimationTimeline({ ...timeline, tracks: undefined, activeTrackId: undefined, mainTrackName: undefined }))
      .not.toHaveProperty('tracks');
  });
});

describe('animation tracks: painting with a hidden track', () => {
  const blocked = (patch: Partial<AnimationTimeline>, layerId: string, mask = false) =>
    isStrokeBlockedByHiddenTrack(faceAndMouth(patch), layerId, mask);

  it('refuses a drawing of a hidden track', () => {
    const tracks = [{ ...faceAndMouth().tracks![0], hidden: true }];
    expect(blocked({ tracks }, 'o')).toBe(true);
    expect(blocked({ tracks }, 'face')).toBe(false);
  });

  it('refuses another track\'s drawing while the active track is hidden, on a filled or an empty frame', () => {
    const tracks = [{ ...faceAndMouth().tracks![0], hidden: true }];
    for (const currentFrame of [2, 7]) {
      expect(blocked({ tracks, activeTrackId: 'mouth', currentFrame }, 'face')).toBe(true);
    }
    // The engine still paints that drawing's mask.
    expect(blocked({ tracks, activeTrackId: 'mouth' }, 'face', true)).toBe(false);
  });

  it('leaves layers outside the timeline drawable', () => {
    const tracks = [{ ...faceAndMouth().tracks![0], hidden: true }];
    expect(blocked({ tracks, activeTrackId: 'mouth' }, 'background')).toBe(false);
  });
});
