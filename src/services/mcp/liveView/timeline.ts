/**
 * The view of every tool that changes frames or timing: the same few frames before and after,
 * what moved, and where one track is drawn and another is not.
 */
import type { AnimationTimeline } from '../../../types/editor';
import {
  getCelSpans,
  getOnionSkinFrames,
  listAnimationTracks,
  MAIN_TRACK_ID,
  trackView,
} from '../../../utils/animationEngine';
import { addOnionGhosts, composeContactSheet, gridLayout, type RgbaImage } from '../../../utils/contactSheet';
import { computeMcpRevision, trackName, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpToolKit';
import { holdAt, spread } from '../tools/storyboard';
import { pixelView, render } from './pixels';
import type { LiveView, LiveViewCall, LiveViewer } from './types';

const TILE_SIZE = 192;
const PAINT_CHECK_SIZE = 512;
const MAX_FRAMES = 6;
const MAX_GHOSTS = 5;
const MAX_CHECKED = 24;
const MAX_LINES = 8;
const MAX_NAMED = 4;

/** The document, or null when no picture of it may be shown: access ended or another is in front. */
export function shownDocument(call: LiveViewCall, docId: string | null = call.ctx.docId): McpEditorSnapshot | null {
  if (call.options.isRevoked?.()) return null;
  const snapshot = call.adapter.getSnapshot();
  return snapshot && snapshot.docId === docId && call.adapter.getActiveDocId() === docId ? snapshot : null;
}

/** As `animation_preview` labels its tiles; only the number where the animation has no such frame. */
export function frameLabel(timeline: AnimationTimeline, frame: number, valid: ReadonlySet<string>): string {
  if (frame >= timeline.totalFrames) return `F${frame}`;
  const hold = holdAt(timeline, frame, valid);
  return `F${frame} ${hold ? `X${hold}` : '-'}`;
}

const layerIds = (snapshot: McpEditorSnapshot) => new Set(snapshot.layers.map((l) => l.id));

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** 1, 2, 3, 7 as "1-3, 7". */
function spans(frames: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const from = frames[i];
    while (frames[i + 1] === frames[i] + 1) i++;
    parts.push(from === frames[i] ? `${from}` : `${from}-${frames[i]}`);
  }
  return parts.join(', ');
}

const ranges = (frames: number[]) => `frame${frames.length === 1 ? '' : 's'} ${spans(frames)}`;

interface Drawing {
  trackId: string;
  track: string;
  start: number;
  hold: number;
}

/** Every drawing of every track, by layer ID. */
function drawingsOf(timeline: AnimationTimeline, valid: ReadonlySet<string>): Map<string, Drawing> {
  const found = new Map<string, Drawing>();
  for (const track of listAnimationTracks(timeline)) {
    for (const span of getCelSpans(trackView(timeline, track.id), valid)) {
      if (found.has(span.layerId)) continue;
      found.set(span.layerId, { trackId: track.id, track: trackName(track), start: span.startFrame, hold: span.duration });
    }
  }
  return found;
}

/** What changed in tracks and timing, in plain words. `focus` is the drawing the call was about. */
function changes(before: McpEditorSnapshot, after: McpEditorSnapshot, focus?: string): string[] {
  const from = before.timeline!;
  const to = after.timeline!;
  const oldValid = layerIds(before);
  const newValid = layerIds(after);
  const oldTracks = listAnimationTracks(from);
  const newTracks = listAnimationTracks(to);
  const were = drawingsOf(from, oldValid);
  const are = drawingsOf(to, newValid);
  const several = new Set([...oldTracks, ...newTracks].map((t) => t.id)).size > 1;
  const on = (track: string) => (several ? ` on "${track}"` : '');
  const lines: string[] = [];

  if (from.totalFrames !== to.totalFrames) lines.push(`Length: ${from.totalFrames} to ${to.totalFrames} frames.`);
  if (from.fps !== to.fps) lines.push(`Playback: ${from.fps} to ${to.fps} fps.`);
  if (from.onionSkin.enabled !== to.onionSkin.enabled) lines.push(`Onion skin is now ${to.onionSkin.enabled ? 'on' : 'off'}.`);
  for (const track of oldTracks) {
    const now = newTracks.find((t) => t.id === track.id);
    if (!now) {
      const drawings = [...were.values()].filter((d) => d.trackId === track.id).length;
      lines.push(`Deleted the track "${trackName(track)}" and its ${count(drawings, 'drawing')}.`);
      continue;
    }
    if (trackName(now) !== trackName(track)) lines.push(`Renamed the track "${trackName(track)}" to "${trackName(now)}".`);
    if (now.hidden !== track.hidden) lines.push(`The track "${trackName(now)}" is now ${now.hidden ? 'hidden' : 'shown'}.`);
  }
  for (const track of newTracks.filter((t) => !oldTracks.some((o) => o.id === t.id))) {
    const empty = Object.keys(track.cels).length === 0;
    lines.push(`Added the ${empty ? 'empty ' : ''}track "${trackName(track)}".`);
  }

  const added = (d: Drawing) => `New drawing at frame ${d.start} (hold ${d.hold})${on(d.track)}.`;
  const removed = (d: Drawing) => `Removed the drawing at frame ${d.start} (hold ${d.hold})${on(d.track)}.`;
  const old = focus ? were.get(focus) : undefined;
  const now = focus ? are.get(focus) : undefined;
  if (old && now) {
    const moved = old.trackId === now.trackId ? '' : ` It moved to the track "${now.track}".`;
    lines.push(`The drawing at frame ${old.start} held ${old.hold}; it now starts at frame ${now.start} and holds ${now.hold}.${moved}`);
  } else if (now) lines.push(added(now));
  else if (old) lines.push(removed(old));

  const onDeletedTrack = (d: Drawing) => !newTracks.some((t) => t.id === d.trackId);
  const named = [
    ...[...are].filter(([id]) => id !== focus && !were.has(id)).map(([, d]) => added(d)),
    ...[...were].filter(([id, d]) => id !== focus && !are.has(id) && !onDeletedTrack(d)).map(([, d]) => removed(d)),
  ];
  lines.push(...named.slice(0, MAX_NAMED));
  if (named.length > MAX_NAMED) lines.push(`And ${named.length - MAX_NAMED} more drawings added or removed.`);

  const shifts = new Map<number, Drawing[]>();
  const reheld: string[] = [];
  for (const [id, d] of were) {
    const next = are.get(id);
    if (id === focus || !next) continue;
    if (next.start !== d.start) shifts.set(next.start - d.start, [...(shifts.get(next.start - d.start) ?? []), d]);
    else if (next.hold !== d.hold) {
      reheld.push(`The drawing at frame ${d.start} held ${d.hold}; it now holds ${next.hold}${on(next.track)}.`);
    }
  }
  for (const [shift, drawings] of shifts) {
    const later = old && drawings.every((d) => d.start > old.start) ? 'later ' : '';
    lines.push(
      `${drawings.length} ${later}drawing${drawings.length === 1 ? '' : 's'} moved ${count(Math.abs(shift), 'frame')} ` +
        `${shift > 0 ? 'later' : 'earlier'}.`
    );
  }
  lines.push(...reheld.slice(0, MAX_NAMED));
  if (reheld.length > MAX_NAMED) lines.push(`And ${reheld.length - MAX_NAMED} more drawings changed hold.`);
  if (old && now && shifts.size === 0) lines.push('No other drawing moved.');

  for (const track of oldTracks) {
    const kept = newTracks.find((t) => t.id === track.id);
    if (!kept) continue;
    const emptied = Object.keys(track.cels)
      .map(Number)
      .filter((f) => f < to.totalFrames && oldValid.has(track.cels[f]) && !newValid.has(kept.cels[f]))
      .sort((a, b) => a - b);
    if (emptied.length > 0) lines.push(`Now empty${on(trackName(kept))}: ${ranges(emptied)}.`);
  }
  return lines;
}

/** Frames where some track shows another drawing than before. */
function retimed(from: AnimationTimeline, to: AnimationTimeline): number[] {
  const key = (timeline: AnimationTimeline, frame: number) =>
    listAnimationTracks(timeline)
      .flatMap((t) => (t.cels[frame] ? [`${t.id}=${t.cels[frame]}`] : []))
      .join();
  return Array.from({ length: to.totalFrames }, (_, f) => f).filter((f) => key(from, f) !== key(to, f));
}

/** The frames where one track falls short of the others in one way. */
interface Gap {
  name: string;
  frames: number[];
  /** The empty drawings; none where nothing is drawn at all. */
  cels: Set<string>;
  /** Tracks drawn on every one of those frames. */
  drawn: string[];
}

function gapLine({ name, frames, cels, drawn }: Gap): string {
  const what = cels.size === 0 ? 'no drawing' : cels.size === 1 ? 'an empty drawing' : 'empty drawings';
  const others = drawn.length > 0 ? `"${drawn[0]}" is drawn` : 'other tracks are drawn';
  return `"${name}" has ${what} on ${ranges(frames)} (${spans(frames.map((f) => f + 1))} in the timeline) while ${others}.`;
}

/** Where one visible track is drawn and another has nothing, or a drawing with no paint. */
async function trackGaps(call: LiveViewCall, snapshot: McpEditorSnapshot, frames: number[]): Promise<string[]> {
  const valid = layerIds(snapshot);
  // A track with no drawing anywhere is not in use yet, so it has no gaps.
  const tracks = listAnimationTracks(snapshot.timeline!)
    .filter((t) => !t.hidden && Object.values(t.cels).some((id) => valid.has(id)));
  if (tracks.length < 2) return [];
  const painted = new Map<string, boolean | null>();
  let unchecked = 0;
  /** Null when it cannot be told. */
  const hasPaint = async (id: string) => {
    let known = painted.get(id);
    if (known !== undefined) return known;
    const layer = snapshot.layers.find((l) => l.id === id)!;
    known = null;
    // Alone, a clipped or fully transparent layer renders blank whatever it holds.
    if (!layer.clipped && layer.opacity > 0) {
      if (painted.size >= MAX_CHECKED) unchecked++;
      else {
        const image = await call.adapter.groups.storyboard.renderLayers(snapshot.docId, [id], PAINT_CHECK_SIZE).catch(() => null);
        if (image) known = image.rgba.some((value, i) => i % 4 === 3 && value > 0);
      }
    }
    painted.set(id, known);
    return known;
  };

  const empty = new Map<string, Gap>();
  const missing = new Map<string, Gap>();
  for (const frame of frames) {
    const row = [];
    for (const track of tracks) {
      const cel = valid.has(track.cels[frame]) ? track.cels[frame] : null;
      row.push({ id: track.id, name: trackName(track), cel, paint: cel ? await hasPaint(cel) : null });
    }
    const drawn = row.filter((r) => r.paint === true).map((r) => r.name);
    if (drawn.length === 0) continue;
    for (const { id, name, cel, paint } of row) {
      if (cel && paint !== false) continue;
      const kind = cel ? empty : missing;
      const gap = kind.get(id) ?? { name, frames: [], cels: new Set<string>(), drawn };
      gap.frames.push(frame);
      if (cel) gap.cels.add(cel);
      gap.drawn = gap.drawn.filter((other) => drawn.includes(other));
      kind.set(id, gap);
    }
  }
  const lines = [...empty.values(), ...missing.values()].map(gapLine);
  return [
    ...lines.slice(0, MAX_LINES),
    ...(lines.length > MAX_LINES ? [`And ${lines.length - MAX_LINES} more.`] : []),
    ...(unchecked > 0 ? [`Drawings not checked for paint: ${unchecked}.`] : []),
  ];
}

const sameBytes = (a: RgbaImage, b: RgbaImage) =>
  a.width === b.width && a.height === b.height && a.rgba.every((value, i) => value === b.rgba[i]);

/** A frame that does not exist. */
const NO_FRAME: RgbaImage = { width: 1, height: 1, rgba: new Uint8Array([40, 40, 40, 255]) };

const timingOf = (timeline: AnimationTimeline) =>
  JSON.stringify([
    timeline.fps,
    timeline.totalFrames,
    listAnimationTracks(timeline).flatMap((t) => (Object.keys(t.cels).length > 0 ? [[t.id, t.cels]] : [])),
  ]);

/** The frames of each document's last strip and the revision it ended on, for `agent_undo`. */
const lastStrips = new WeakMap<McpEditorAdapter, Map<string, { revision: unknown; frames: number[] }>>();

function remember({ adapter, ctx }: LiveViewCall, revision: unknown, frames: number[]): void {
  const documents = lastStrips.get(adapter) ?? new Map();
  lastStrips.set(adapter, documents.set(ctx.docId, { revision, frames }));
}

/**
 * Keeps small pictures of `wanted`, most important first, and returns what compares them with the
 * same frames after the action. `focus` names the drawing the call was about.
 */
async function strip(
  call: LiveViewCall,
  wanted: Array<number | undefined>,
  focus?: (result: Record<string, unknown>) => string | undefined
): ReturnType<LiveViewer> {
  const current = shownDocument(call);
  if (!current?.timeline) return async () => null;
  // Copied, so nothing the action changes in place is read as what was there before it.
  const before = { ...current, layers: [...current.layers] };
  const from = current.timeline;
  const frames = [...new Set(wanted.filter((f): f is number => f !== undefined && f >= 0))]
    .slice(0, MAX_FRAMES)
    .sort((a, b) => a - b);
  const tile = gridLayout(frames.length, 2, before.width, before.height, TILE_SIZE);
  const size = Math.max(tile.tileWidth, tile.tileHeight);
  const renderFrames = async (timeline: AnimationTimeline) => {
    const pictures = new Map<number, RgbaImage | null>();
    for (const f of frames) {
      if (f >= timeline.totalFrames) continue;
      pictures.set(f, await render(call.adapter, call.ctx.docId, size, f).catch(() => null));
    }
    return pictures;
  };
  const earlier = await renderFrames(from);

  return async (result): Promise<LiveView | null> => {
    const after = shownDocument(call);
    if (!after?.timeline) return null;
    const to = after.timeline;
    const later = await renderFrames(to);
    const shown = frames.filter((f) => earlier.has(f) || later.has(f));
    const structured = result.structuredContent ?? {};
    const gaps = await trackGaps(
      call,
      after,
      [...new Set([...shown.filter((f) => f < to.totalFrames), ...retimed(from, to)])]
        .slice(0, MAX_CHECKED)
        .sort((a, b) => a - b)
    );
    if (!shownDocument(call)) return null;

    const oldValid = layerIds(before);
    const newValid = layerIds(after);
    const oldLabels = shown.map((f) => frameLabel(from, f, oldValid));
    const newLabels = shown.map((f) => frameLabel(to, f, newValid));
    const failed = [...earlier.values(), ...later.values()].some((picture) => !picture);
    const unchanged = !failed && timingOf(from) === timingOf(to) && shown.every((f) => {
      const a = earlier.get(f);
      const b = later.get(f);
      return a && b ? sameBytes(a, b) : a === b;
    });
    let image: RgbaImage | null = null;
    let note = 'Top row before, bottom row after.';
    if (failed) note = 'The frames could not be rendered, so there is no picture.';
    else if (unchanged || shown.length === 0) note = 'Nothing changed in these frames or in the timing, so there is no picture.';
    else {
      image = composeContactSheet(gridLayout(shown.length, 2, after.width, after.height, size), [
        ...shown.map((f, i) => ({ image: earlier.get(f) ?? NO_FRAME, label: oldLabels[i] })),
        ...shown.map((f, i) => ({ image: later.get(f) ?? NO_FRAME, label: newLabels[i] })),
      ]);
    }
    const facts = changes(before, after, focus?.(structured));
    // An undo's own strip is not kept: the change before it may well be a drawing.
    if (call.tool !== 'agent_undo') remember(call, structured.revision, shown);
    return {
      image,
      text: [[...facts, note].join(' '), ...gaps].join('\n'),
      meta: { frames: shown, before: oldLabels, after: newLabels },
    };
  };
}

/** The frames that show what a cel tool did, the most important first. */
function aroundDrawing(tool: string, args: Record<string, unknown>, timeline: AnimationTimeline, valid: ReadonlySet<string>) {
  const frame = args.frame as number;
  const spans = getCelSpans(trackView(timeline, (args.track as string | undefined) ?? MAIN_TRACK_ID), valid);
  const here = spans.find((s) => frame >= s.startFrame && frame < s.startFrame + s.duration);
  const next = spans.find((s) => s.startFrame > (here?.startFrame ?? frame))?.startFrame;
  const start = here?.startFrame;
  const end = here && here.startFrame + here.duration - 1;
  const earlier = start === undefined ? undefined : start - 1;
  if (tool === 'cel_create') return { here, frames: [frame, frame - 1, start, end, next, frame + 1] };
  if (!here) return { here, frames: [frame] };
  if (tool === 'cel_hold') {
    const length = args.duration as number;
    const pushed = next === undefined ? undefined : Math.max(next, here.startFrame + length);
    return { here, frames: [start, end, here.startFrame + length - 1, pushed, earlier, next] };
  }
  if (tool === 'cel_move') {
    const to = args.toFrame as number;
    return { here, frames: [to, start, end, to + here.duration - 1, earlier, next] };
  }
  if (tool === 'cel_duplicate') {
    // The copy starts right after its source and pushes the next drawing on.
    return { here, frames: [start, end, end! + 1, next === undefined ? undefined : next + 1, earlier, next] };
  }
  return { here, frames: [start, end, earlier, next] };
}

/** fps changes no picture, only how long the clip lasts. */
const fpsView: LiveViewer = async (call) => {
  const before = shownDocument(call)?.timeline;
  return async () => {
    const after = shownDocument(call)?.timeline;
    if (!before || !after) return null;
    const seconds = (timeline: AnimationTimeline) => +(timeline.totalFrames / timeline.fps).toFixed(2);
    return {
      image: null,
      text: `${before.fps} fps to ${after.fps} fps: the clip of ${after.totalFrames} frames lasted ` +
        `${seconds(before)} s and now lasts ${seconds(after)} s.`,
      meta: { fps: after.fps, seconds: seconds(after) },
    };
  };
};

const tintOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

const onionView: LiveViewer = async (call) => {
  const before = shownDocument(call)?.timeline?.onionSkin;
  return async () => {
    const snapshot = shownDocument(call);
    if (!before || !snapshot?.timeline) return null;
    const timeline = snapshot.timeline;
    const settings = ({ prevFrames, nextFrames, opacity }: typeof before) =>
      `${prevFrames} previous, ${nextFrames} next, opacity ${opacity}`;
    const on = (enabled: boolean) => (enabled ? 'on' : 'off');
    const facts = `Onion skin was ${on(before.enabled)}, is now ${on(timeline.onionSkin.enabled)} ` +
      `(before: ${settings(before)}; now: ${settings(timeline.onionSkin)}).`;
    const frame = timeline.currentFrame;
    const meta = { frame, enabled: timeline.onionSkin.enabled };
    // The nearest ones, drawn farthest first.
    const ghosts = getOnionSkinFrames(timeline, layerIds(snapshot))
      .sort((a, b) => Math.abs(a.frame - frame) - Math.abs(b.frame - frame))
      .slice(0, MAX_GHOSTS)
      .reverse();
    if (ghosts.length === 0) {
      const why = timeline.onionSkin.enabled ? ' There is no other drawing to show as a ghost.' : '';
      return { image: null, text: facts + why, meta };
    }
    const size = call.look === 'wide' ? 768 : 512;
    const picture = await render(call.adapter, snapshot.docId, size, frame);
    const drawn: Parameters<typeof addOnionGhosts>[1] = [];
    for (const ghost of ghosts) {
      const image = await call.adapter.groups.storyboard.renderLayers(snapshot.docId, [ghost.layerId], size);
      if (!image) throw new Error('A ghost could not be rendered.');
      drawn.push({ image, tint: tintOf(ghost.tint) });
    }
    if (!shownDocument(call)) return null;
    const described = [...ghosts]
      .sort((a, b) => a.frame - b.frame)
      .map((g) => `frame ${g.frame} (${g.direction === 'prev' ? 'before' : 'after'}, tinted ${g.tint})`)
      .join(', ');
    return { image: addOnionGhosts(picture, drawn), text: `${facts} Frame ${frame} with ${described}.`, meta };
  };
};

export const timelineView: LiveViewer = async (call) => {
  const { tool, args } = call;
  if (tool === 'timeline_set_fps') return fpsView(call);
  if (tool === 'onion_skin_set') return onionView(call);
  const before = shownDocument(call);
  if (!before?.timeline) return async () => null;
  const timeline = before.timeline;
  const valid = layerIds(before);

  if (tool === 'timeline_set_length') {
    const length = args.frames as number;
    return strip(call, [length - 1, timeline.totalFrames - 1, length - 2, timeline.totalFrames - 2]);
  }
  if (tool.startsWith('track_')) {
    const id = args.trackId as string | undefined;
    const spans = id && listAnimationTracks(timeline).some((t) => t.id === id) ? getCelSpans(trackView(timeline, id), valid) : [];
    const starts = spans.length > 0 ? spread(spans.map((s) => s.startFrame), MAX_FRAMES) : [timeline.currentFrame];
    return strip(call, starts);
  }
  const { here, frames } = aroundDrawing(tool, args, timeline, valid);
  const made = tool === 'cel_create' || tool === 'cel_duplicate';
  return strip(call, frames, (result) => (made ? (result.layerId as string) : here?.layerId));
};

/**
 * An undo shows what came back the way the action showed itself: the frame strip after a change
 * of timing, else the changed pixels. Without that memory the timing is still told in words.
 */
export const undoView: LiveViewer = async (call) => {
  const current = shownDocument(call);
  if (!current) return async () => null;
  const kept = lastStrips.get(call.adapter)?.get(call.ctx.docId);
  if (kept && kept.revision === computeMcpRevision(current, await call.adapter.getHistoryKey(call.ctx.docId))) {
    return timelineBatchView(call, kept.frames);
  }
  const before = { ...current, layers: [...current.layers] };
  const compare = await pixelView(call);
  return async (result) => {
    const view = await compare(result);
    const after = shownDocument(call);
    if (!view || !before.timeline || !after?.timeline) return view;
    const facts = changes(before, after);
    return facts.length > 0 ? { ...view, text: `${facts.join(' ')} ${view.text}` } : view;
  };
};

/** The view of a batch with timeline steps; `frames` are the frames those steps name. */
export async function timelineBatchView(call: LiveViewCall, frames: number[]): ReturnType<LiveViewer> {
  const timeline = shownDocument(call)?.timeline;
  if (!timeline) return async () => null;
  const named = frames.length > 0 ? frames : [timeline.currentFrame, timeline.totalFrames - 1];
  // Their neighbours fill what is left: a longer hold shows beside its first frame, not on it.
  return strip(call, [...named, ...named.map((f) => f + 1), ...named.map((f) => f - 1)]);
}
