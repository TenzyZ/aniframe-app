/**
 * Storyboards: `storyboard_create` lays panels out in the open canvas, `animation_preview`
 * shows several moments of an animation at once.
 */
import { t } from '../../../i18n';
import type { AnimationTimeline } from '../../../types/editor';
import {
  getCelSpanAtFrame,
  getCelSpans,
  getDrawingStartFrames,
  getShownCelIds,
  MAIN_TRACK_ID,
  trackView,
} from '../../../utils/animationEngine';
import { addOnionGhosts, composeContactSheet, layoutContactSheet, type RgbaImage } from '../../../utils/contactSheet';
import { PANEL_ASPECTS, fitRect, layoutStoryboard, paintStoryboardPage, type PanelAspect } from '../../../utils/storyboardLayout';
import type { McpCallToolResult } from '../mcpIpc';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import { MCP_LIMITS, celTrack, frame, objectSchema, revision, type JsonSchema } from '../mcpSchema';
import { ToolError, isLockedWithAncestors, requireTimeline, requireTrack, type McpTool, type McpToolContext } from '../mcpToolKit';

export interface StoryboardText {
  text: string;
  x: number;
  y: number;
  size: number;
  maxWidth: number;
}

export interface StoryboardLayerSpec {
  kind: 'folder' | 'raster' | 'text' | 'cel';
  name: string;
  /** Index of the folder this is in, earlier in the list. */
  parent?: number;
  /** The words of a `text` layer, or notes drawn onto a `cel`. */
  text?: StoryboardText;
  /** `cel` only: the frame it starts at. */
  frame?: number;
  /** `raster` only: the pixels it starts with, the size of the canvas. */
  picture?: { width: number; height: number; rgba: Uint8Array };
}

/** What goes into the same undo step as the new layers. */
export interface StoryboardExtras {
  /** Words drawn onto an existing empty layer. */
  notes?: { layerId: string; text: StoryboardText };
  /** The animation timing, given the IDs of the new layers. */
  timing?: (layerIds: string[]) => AnimationTimeline;
}

export interface StoryboardAdapter {
  /** Adds the layers, listed top first, above everything else, with their pixels, as one undo step. */
  addLayers(docId: string, specs: StoryboardLayerSpec[], extras?: StoryboardExtras): Promise<string[]>;
  /** Whether anything but the paper shows at this frame. */
  hasArtwork(docId: string, frame: number): Promise<boolean>;
  /** Only these layers on a transparent background. */
  renderLayers(docId: string, layerIds: string[], maxSize: number): Promise<RgbaImage | null>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    storyboard: StoryboardAdapter;
  }
}

const MAX_PANELS = 24;
/** A storyboard page is painted as one picture, so very large canvases are refused. */
const MAX_PAGE_SIDE = 8192;

const NOTE_LENGTHS = { camera: 80, action: 240, dialogue: 240, sound: 80 } as const;
type Note = keyof typeof NOTE_LENGTHS;
type Panel = Partial<Record<Note, string>> & { shot?: string; frames?: number };

const noteLabels = (): Record<Note, string> => ({
  camera: t('Camera'),
  action: t('Action'),
  dialogue: t('Dialogue'),
  sound: t('Sound'),
});

const text = (maxLength: number): JsonSchema => ({ type: 'string', minLength: 1, maxLength });

const panelSchema = objectSchema({
  shot: { ...text(24), description: 'Shot name, e.g. "C01". Defaults to the panel number.' },
  camera: { ...text(NOTE_LENGTHS.camera), description: 'Framing and camera move.' },
  action: text(NOTE_LENGTHS.action),
  dialogue: text(NOTE_LENGTHS.dialogue),
  sound: text(NOTE_LENGTHS.sound),
  frames: {
    type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFrames,
    description: 'How long the panel lasts, in frames. In an animatic it defaults to one second.',
  },
});

function noteLines(panel: Panel): string[] {
  const labels = noteLabels();
  return (Object.keys(NOTE_LENGTHS) as Note[]).flatMap((key) => (panel[key] ? [`${labels[key]}: ${panel[key]}`] : []));
}

const panelName = (panel: Panel, i: number) => panel.shot?.trim() || t('Panel {n}', { n: i + 1 });

async function createSheet(tool: McpToolContext, panels: Panel[], aspect: number) {
  const { adapter, ctx, snapshot } = tool;
  const { width, height } = snapshot;
  if (Math.max(width, height) > MAX_PAGE_SIDE) {
    throw new ToolError(`A storyboard page is at most ${MAX_PAGE_SIDE} px on a side. Make the canvas smaller with canvas_resize.`);
  }
  const names = panels.map(panelName);
  const layout = layoutStoryboard(
    width,
    height,
    aspect,
    panels.map((panel, i) => [
      panel.frames === undefined ? names[i] : `${names[i]} · ${t('{n} frames', { n: panel.frames })}`,
      ...noteLines(panel),
    ])
  );
  if (!layout) {
    throw new ToolError(`${panels.length} panels do not fit on ${width}x${height}. Use fewer panels or a larger canvas (canvas_resize).`);
  }

  const specs: StoryboardLayerSpec[] = [{ kind: 'folder', name: t('Storyboard') }];
  const drawings: number[] = [];
  layout.panels.forEach((panel, i) => {
    const folder = specs.push({ kind: 'folder', name: names[i], parent: 0 }) - 1;
    const words = { text: panel.lines.join('\n'), ...panel.text, size: layout.fontSize, maxWidth: panel.text.width };
    specs.push({ kind: 'text', name: t('{name} notes', { name: names[i] }), parent: folder, text: words });
    drawings.push(specs.push({ kind: 'raster', name: t('{name} drawing', { name: names[i] }), parent: folder }) - 1);
  });
  const rgba = paintStoryboardPage(width, height, layout.panels.map((panel) => panel.picture));
  const page = specs.push({ kind: 'raster', name: t('Storyboard page'), parent: 0, picture: { width, height, rgba } }) - 1;

  const ids = await adapter.groups.storyboard.addLayers(ctx.docId, specs);
  adapter.selectLayer(ctx.docId, ids[drawings[0]]);

  const shortened = layout.panels.flatMap((panel, i) => (panel.truncated ? [i + 1] : []));
  return tool.finishWrite(
    `Laid out ${panels.length} panel(s) in a ${layout.columns}x${layout.rows} grid on a white page above the existing layers. ` +
      'Draw each panel on its layerId, inside its picture rectangle.' +
      (shortened.length > 0 ? ` The notes of panel(s) ${shortened.join(', ')} were shortened to fit.` : ''),
    [ids[page]],
    {
      layout: 'sheet',
      layerId: ids[drawings[0]],
      folderId: ids[0],
      panels: panels.map((panel, i) => ({
        panel: i + 1,
        shot: names[i],
        layerId: ids[drawings[i]],
        picture: layout.panels[i].picture,
        ...(panel.frames === undefined ? {} : { frames: panel.frames }),
      })),
    }
  );
}

async function createAnimatic(tool: McpToolContext, panels: Panel[], aspect: number, showNotes: boolean) {
  const { adapter, ctx, snapshot } = tool;
  const timeline = requireTimeline(snapshot);
  const { width, height } = snapshot;
  const lengths = panels.map((panel) => panel.frames ?? timeline.fps);
  const total = lengths.reduce((sum, n) => sum + n, 0);
  if (total > MCP_LIMITS.maxFrames) {
    throw new ToolError(
      `These panels need ${total} frames and an animation holds ${MCP_LIMITS.maxFrames}. Give panels fewer frames, make two animatics, ` +
        'or lower the frame rate first (timeline_set_fps) and give frames to match.'
    );
  }

  const valid = new Set(snapshot.layers.map((l) => l.id));
  const spans = getCelSpans(timeline, valid);
  // The animatic takes over the main track, so drawings on other tracks would lose their places.
  const elsewhere = (timeline.tracks ?? []).some((track) => Object.values(track.cels).some((id) => valid.has(id)));
  if (elsewhere || spans.length > 1 || (await adapter.groups.storyboard.hasArtwork(ctx.docId, spans[0]?.startFrame ?? 0))) {
    throw new ToolError(
      'This animation already has drawings, and an animatic would replace its timing. Open a new one with canvas_new (mode animation), or ask the artist.'
    );
  }
  // The empty first cel of a new animation becomes panel 1, so no spare layer is left behind.
  const first = snapshot.layers.find((l) => l.id === spans[0]?.layerId);
  if (first && (isLockedWithAncestors(snapshot, first) || !adapter.isLayerEffectivelyVisible(first.id) || first.type !== 'raster')) {
    throw new ToolError(`The cel layer "${first.name}" is locked or hidden. Ask the artist, or open a new animation.`);
  }

  const starts = lengths.map((_, i) => lengths.slice(0, i).reduce((sum, n) => sum + n, 0));
  const pictures = { x: 0, y: 0, width, height };
  const picture = fitRect(pictures, aspect);
  let words: StoryboardText[] = [];
  if (showNotes) {
    // Small enough for one 1024 px chunk of the text renderer.
    const size = Math.max(12, Math.min(28, Math.round(Math.min(width, height) / 30)));
    const inset = Math.round(size / 2);
    words = panels.map((panel, i) => {
      const lines = [panelName(panel, i), ...noteLines(panel)];
      return { text: lines.join('\n'), x: inset, y: inset, size, maxWidth: Math.min(900, width - 2 * inset) };
    });
  }

  const added = panels
    .map((_, i): StoryboardLayerSpec => ({ kind: 'cel', name: '', frame: starts[i], ...(words[i] ? { text: words[i] } : {}) }))
    .slice(first ? 1 : 0);
  const panelLayers = (newIds: string[]) => (first ? [first.id, ...newIds] : newIds);
  // The layers, their notes and the timing are one step, so Undo and Redo never separate them.
  const made = await adapter.groups.storyboard.addLayers(ctx.docId, added, {
    ...(first && words[0] ? { notes: { layerId: first.id, text: words[0] } } : {}),
    timing: (newIds) => {
      const cels: Record<number, string> = {};
      panelLayers(newIds).forEach((id, i) => {
        for (let f = starts[i]; f < starts[i] + lengths[i]; f++) cels[f] = id;
      });
      return { ...timeline, cels, totalFrames: total, currentFrame: 0, isPlaying: false };
    },
  });
  const ids = panelLayers(made);
  await adapter.selectFrame(ctx.docId, 0);

  return tool.finishWrite(
    `Laid out an animatic of ${panels.length} panel(s), ${total} frames at ${timeline.fps} fps. Draw each panel on its layerId.` +
      `${showNotes ? ' The notes are drawn on the cels.' : ''}`,
    ids,
    {
      layout: 'animatic',
      layerId: ids[0],
      fps: timeline.fps,
      totalFrames: total,
      panels: panels.map(({ frames: _, shot: __, ...notes }, i) => ({
        panel: i + 1,
        shot: panelName(panels[i], i),
        layerId: ids[i],
        picture,
        startFrame: starts[i],
        endFrame: starts[i] + lengths[i] - 1,
        ...notes,
      })),
    }
  );
}

const storyboardCreate: McpTool = {
  name: 'storyboard_create',
  title: 'Create storyboard',
  description:
    'Use this whenever asked to make, draw or plan a storyboard, animatic, shot list or panel sequence: Aniframe lays out the panels in its open canvas, ready for you to draw. In a drawing it makes a storyboard page (picture boxes with shot, camera, action and dialogue notes, one layer to draw on per panel). In an animation it makes an animatic: one cel per panel, held for its length. Returns each panel\'s layerId and picture rectangle. One agent_undo removes it all.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      panels: { type: 'array', minItems: 1, maxItems: MAX_PANELS, items: panelSchema },
      layout: {
        type: 'string',
        enum: ['sheet', 'animatic'],
        description: 'sheet needs a drawing canvas, animatic an animation. Defaults to what the open canvas is.',
      },
      aspect: {
        type: 'string',
        enum: Object.keys(PANEL_ASPECTS),
        description: 'Shape of the pictures. Defaults to 16:9 on a sheet and the whole canvas in an animatic.',
      },
      showNotes: { type: 'boolean', description: 'animatic only: also write the notes on each cel. Defaults to false.' },
    },
    ['expectedRevision', 'panels']
  ),
  kind: 'write',
  batch: false,
  async run(tool) {
    const panels = tool.args.panels as Panel[];
    const animated = tool.snapshot.timeline !== null;
    const layout = (tool.args.layout as 'sheet' | 'animatic' | undefined) ?? (animated ? 'animatic' : 'sheet');
    const aspect = tool.args.aspect as PanelAspect | undefined;
    if (layout === 'sheet') {
      if (animated) throw new ToolError('A storyboard sheet needs a drawing canvas, and this is an animation. Use layout animatic, or canvas_new with mode drawing.');
      if (tool.args.showNotes !== undefined) throw new ToolError('showNotes is for an animatic. A sheet always shows the notes.');
      return createSheet(tool, panels, PANEL_ASPECTS[aspect ?? '16:9']);
    }
    if (!animated) throw new ToolError('An animatic needs an animation, and this is a drawing. Use layout sheet, or canvas_new with mode animation.');
    const own = tool.snapshot.width / tool.snapshot.height;
    return createAnimatic(tool, panels, aspect ? PANEL_ASPECTS[aspect] : own, tool.args.showNotes === true);
  },
};

const MAX_TILES = 24;
const SHEET_SIZE = MCP_LIMITS.maxPreviewSize;
const BEFORE: [number, number, number] = [230, 50, 50];
const AFTER: [number, number, number] = [40, 90, 230];

/** How long the picture at `frame` stays the same, on every track; 0 where nothing is drawn. */
export function holdAt(timeline: AnimationTimeline, frame: number, valid: ReadonlySet<string>): number {
  const key = (at: number) => getShownCelIds(timeline, at, valid).join('\n');
  const shown = key(frame);
  if (!shown) return 0;
  let start = frame;
  let end = frame + 1;
  while (start > 0 && key(start - 1) === shown) start--;
  while (end < timeline.totalFrames && key(end) === shown) end++;
  return end - start;
}

/** At most `max` items, spread over the whole list and keeping both ends. */
export function spread<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.round((i * (items.length - 1)) / (max - 1))]);
}

function imageResult(image: RgbaImage, summary: string, meta: Record<string, unknown>): McpCallToolResult {
  return {
    content: [
      { type: 'image', data: bytesToBase64(encodeRgbaPng(image.width, image.height, image.rgba)), mimeType: 'image/png' },
      { type: 'text', text: summary },
    ],
    structuredContent: { width: image.width, height: image.height, ...meta },
  };
}

const animationPreview: McpTool = {
  name: 'animation_preview',
  title: 'Animation preview',
  description:
    'See several moments of an animation in one picture, to judge motion, timing and continuity. By default a contact sheet with one tile per cel, labelled with its zero-based frame and hold length (F12 X4 is frame 12, held 4 frames). mode onion shows one frame with the drawing before it tinted red and the one after it tinted blue.',
  schema: objectSchema({
    mode: { type: 'string', enum: ['sheet', 'onion'], description: 'Defaults to sheet.' },
    frames: {
      type: 'array', minItems: 1, maxItems: MAX_TILES, items: frame,
      description: 'sheet only: the frames to show. Defaults to the start of every cel, at most 24.',
    },
    frame: { ...frame, description: 'onion only: the frame to look at. Defaults to the current one.' },
    track: { ...celTrack, description: 'onion only: the animation track compared. Defaults to main.' },
  }),
  kind: 'read',
  async run({ ctx, args, adapter, snapshot }) {
    const timeline = requireTimeline(snapshot);
    const { totalFrames } = timeline;
    const onion = args.mode === 'onion';
    const chosen = args.frames as number[] | undefined;
    if (onion && chosen) throw new ToolError('frames is for the sheet. For onion give frame.');
    if (!onion && args.frame !== undefined) throw new ToolError('frame is for mode onion. For the sheet give frames.');
    const outside = [...(chosen ?? []), (args.frame as number | undefined) ?? 0].find((f) => f >= totalFrames);
    if (outside !== undefined) throw new ToolError(`The timeline has ${totalFrames} frames (0..${totalFrames - 1}).`);

    const valid = new Set(snapshot.layers.map((l) => l.id));
    const trackId = (args.track as string | undefined) ?? MAIN_TRACK_ID;
    if (!onion && args.track !== undefined) throw new ToolError('track is for mode onion. The sheet shows every track.');
    requireTrack(timeline, trackId);
    const view = trackView(timeline, trackId);
    const render = async (f: number, size: number) => {
      const image = await adapter.renderPreview(ctx.docId, size, { frame: f });
      if (!image) throw new ToolError('The preview could not be rendered. The GPU canvas may not be ready.');
      return image;
    };

    if (onion) {
      const at = (args.frame as number | undefined) ?? timeline.currentFrame;
      const spans = getCelSpans(view, valid);
      const here = getCelSpanAtFrame(view, at, valid);
      const before = spans.filter((s) => s.startFrame + s.duration <= at && s.layerId !== here?.layerId).pop();
      const after = spans.find((s) => s.startFrame > at && s.layerId !== here?.layerId);
      if (!before && !after) throw new ToolError(`There is no other drawing before or after frame ${at} to compare with.`);
      const ghosts: Parameters<typeof addOnionGhosts>[1] = [];
      for (const [span, tint] of [[before, BEFORE], [after, AFTER]] as const) {
        if (!span) continue;
        const image = await adapter.groups.storyboard.renderLayers(ctx.docId, [span.layerId], SHEET_SIZE);
        if (!image) throw new ToolError('The onion skin could not be rendered. The GPU canvas may not be ready.');
        ghosts.push({ image, tint });
      }
      const picture = addOnionGhosts(await render(at, SHEET_SIZE), ghosts);
      const described = [
        before ? `frame ${before.startFrame} (before) in red` : null,
        after ? `frame ${after.startFrame} (after) in blue` : null,
      ].filter(Boolean).join(' and ');
      return imageResult(picture, `Frame ${at} with ${described}.`, {
        frame: at, before: before?.startFrame ?? null, after: after?.startFrame ?? null,
      });
    }

    const starts = getDrawingStartFrames(timeline, valid);
    const frames = chosen ?? spread(starts.length > 0 ? starts : [0], MAX_TILES);
    const layout = layoutContactSheet(frames.length, snapshot.width, snapshot.height, SHEET_SIZE);
    const size = Math.max(layout.tileWidth, layout.tileHeight);
    const tiles = [];
    const shown = [];
    for (const f of frames) {
      const hold = holdAt(timeline, f, valid);
      tiles.push({ image: await render(f, size), label: `F${f} ${hold ? `X${hold}` : '-'}` });
      shown.push({ frame: f, hold });
    }
    const left = chosen ? 0 : starts.length - frames.length;
    return imageResult(
      composeContactSheet(layout, tiles),
      `${frames.length} moment(s) of ${totalFrames} frames at ${timeline.fps} fps, in reading order.` +
        (left > 0 ? ` ${left} cel(s) are left out: give frames to see them.` : ''),
      { fps: timeline.fps, totalFrames, columns: layout.columns, tiles: shown }
    );
  },
};

export const storyboardTools: McpTool[] = [storyboardCreate, animationPreview];

export const storyboardGuide =
  'STORYBOARD: When asked for a storyboard, animatic or shot list, work in Aniframe. Read the brief, choose the shots, and call storyboard_create once with every panel and its camera, action and dialogue: in a drawing canvas for a page, in an animation for a timed animatic. Then draw rough pencil thumbnails panel by panel on the returned layerIds, inside each picture rectangle, in small passes, judging each from the reply; for an animatic check timing and continuity with animation_preview.';
