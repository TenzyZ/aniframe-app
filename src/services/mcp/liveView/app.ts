/**
 * The views of tools that change what the artist looks at, not the artwork's pixels or timing:
 * the frame or layer in front, 3D views, the tracing guide, documents, colours and exports.
 */
import { getFolderDescendantIds } from '../../../hooks/layerManager/layerTreeOps';
import { buildCelVisibilityOverrides, getCelSpanAtFrame, listAnimationTracks, trackView } from '../../../utils/animationEngine';
import { composeContactSheet, gridLayout, type RgbaImage } from '../../../utils/contactSheet';
import { shrinkRgba } from '../../../utils/pixelPatch';
import { compositeOver } from '../../../utils/scene3dMath';
import { isHiddenCel, trackName, type McpEditorSnapshot } from '../mcpToolKit';
import { spread } from '../tools/storyboard';
import { guideToShow, withGuide } from './guide';
import { render } from './pixels';
import { frameLabel, shownDocument } from './timeline';
import type { LiveView, LiveViewCall, LiveViewer } from './types';

const AUTO_SIZE = 512;
const WIDE_SIZE = 768;
const BLANK_SIZE = 256;
const TILE_SIZE = 192;
const SWATCH_SIZE = 40;
/** The side of the area shown around a picked colour, in document pixels. */
const PICK_AREA = 64;
const MAX_FRAMES = 6;

const sizeOf = (call: LiveViewCall) => (call.look === 'wide' ? WIDE_SIZE : AUTO_SIZE);

/**
 * A view that needs nothing from before the action. No picture is returned if access ended, or
 * the document left the front, while it was made.
 */
function afterwards(
  view: (call: LiveViewCall, snapshot: McpEditorSnapshot, result: Record<string, unknown>) => Promise<LiveView | null>,
  documentOf: (call: LiveViewCall) => string | null = (call) => call.ctx.docId
): LiveViewer {
  return async (call) => async (result) => {
    const docId = documentOf(call);
    const snapshot = shownDocument(call, docId);
    if (!snapshot) return null;
    const made = await view(call, snapshot, result.structuredContent ?? {});
    return shownDocument(call, docId) ? made : null;
  };
}

/** The document the call ended on, which opening another one makes a new one. */
const inFront = (call: LiveViewCall) => call.adapter.getActiveDocId();

const currentFrame = (snapshot: McpEditorSnapshot) => snapshot.timeline?.currentFrame ?? null;

export const frameSelectView = afterwards(async (call, snapshot) => {
  const frame = currentFrame(snapshot);
  const image = await render(call.adapter, snapshot.docId, sizeOf(call), frame);
  const { timeline } = snapshot;
  if (!timeline || frame === null) return { image, text: 'The whole canvas.', meta: {} };
  const valid = new Set(snapshot.layers.map((l) => l.id));
  const holds = listAnimationTracks(timeline).map((track) => {
    const span = getCelSpanAtFrame(trackView(timeline, track.id), frame, valid);
    const name = `"${trackName(track)}"${track.hidden ? ' (hidden)' : ''}`;
    if (!span) return `${name} has nothing drawn`;
    return `${name} holds ${span.duration} frame${span.duration === 1 ? '' : 's'} ` +
      `(${span.startFrame}-${span.startFrame + span.duration - 1})`;
  });
  return { image, text: `Frame ${frame} (${frame + 1} in the timeline). ${holds.join('; ')}.`, meta: { frame } };
});

export const layerSelectView = afterwards(async (call, snapshot) => {
  const layer = snapshot.layers.find((l) => l.id === call.args.layerId);
  if (!layer) return null;
  const frame = currentFrame(snapshot);
  const size = sizeOf(call);
  // Two tiles side by side, with room for the sheet's own margins.
  const layout = gridLayout(2, 1, snapshot.width, snapshot.height, size - 32, size);
  const side = Math.max(layout.tileWidth, layout.tileHeight);
  const picture = await render(call.adapter, snapshot.docId, side, frame);
  // What the artist hid inside a folder stays hidden.
  const inside = getFolderDescendantIds(snapshot.layers, layer.id)
    .filter((id) => snapshot.layers.some((l) => l.id === id && l.visible));
  const alone = await call.adapter.groups.storyboard.renderLayers(snapshot.docId, [layer.id, ...inside], side);
  if (!alone) throw new Error('The layer could not be rendered.');
  const painted = alone.rgba.some((value, i) => i % 4 === 3 && value > 0);
  // Grey behind it, so both dark and white paint show.
  const grey = new Uint8ClampedArray(alone.rgba.length).fill(200);
  const image = composeContactSheet(layout, [
    { image: picture, label: '' },
    { image: { ...alone, rgba: compositeOver(grey, alone.rgba) }, label: '' },
  ]);
  const notes = [
    painted ? '' : ` "${layer.name}" has nothing painted.`,
    layer.clipped ? ' It is clipped, so alone it may look empty.' : '',
    isHiddenCel(snapshot, layer.id) ? ' It is not shown on this frame.' : '',
  ].join('');
  return {
    image,
    text: `Left: ${frame === null ? 'the canvas' : `frame ${frame}`}. Right: "${layer.name}" alone, on grey.${notes}`,
    meta: { frame, layerId: layer.id, painted },
  };
});

export const scene3dView = afterwards(async (call, snapshot) => {
  const { scene3d } = call.adapter.groups;
  const state = scene3d.state();
  const under = await render(call.adapter, snapshot.docId, sizeOf(call), currentFrame(snapshot));
  const bare = (why: string) => ({ image: under, text: `${why}; this is the canvas without it.`, meta: { open: state.open } });
  if (!state.open) return bare('The 3D view is closed');
  if (!state.view) return bare('The 3D view is still starting');
  if (state.model.kind === 'none') return bare('The 3D view has no model loaded');
  const view = await scene3d.capture(snapshot.docId, under.width, under.height);
  return {
    image: { width: under.width, height: under.height, rgba: compositeOver(under.rgba, view, state.look.opacity) },
    text: 'The 3D view over the drawing, without grid or handles.',
    meta: { open: true },
  };
});

export const studio3dView = afterwards(async (call, snapshot) => {
  const { scene3d } = call.adapter.groups;
  if (!scene3d.studioState().panelOpen) {
    return {
      image: null,
      text: 'The 3D studio panel is closed, so there is no picture. Open it with studio3d_set openPanel true.',
      meta: { panelOpen: false },
    };
  }
  return {
    image: await scene3d.studioCapture(snapshot.docId, sizeOf(call)),
    text: 'The 3D studio panel\'s picture.',
    meta: { panelOpen: true },
  };
});

const NO_GUIDE = {
  none: 'There is no tracing guide; this is the canvas alone.',
  hidden: 'The tracing guide is hidden; this is the canvas alone.',
  private: 'The tracing guide is made from a reference the artist does not share, so this is the canvas without it.',
};

export const guideView = afterwards(async (call, snapshot) => {
  const { timeline, width, height, docId } = snapshot;
  const rendered = await call.adapter.groups.raster.render(docId, {
    maxSize: sizeOf(call),
    crop: null,
    visibility: timeline ? buildCelVisibilityOverrides(timeline, timeline.currentFrame) : {},
  });
  const shown = guideToShow(docId, call.options.references);
  return {
    image: 'guide' in shown ? withGuide(rendered, { x: 0, y: 0, width, height }, shown.guide) : rendered,
    text: 'guide' in shown ? 'The canvas with the tracing guide over it.' : NO_GUIDE[shown.why],
    meta: { guide: 'guide' in shown },
  };
});

export const documentView = afterwards(async (call, snapshot) => {
  const frame = currentFrame(snapshot);
  const picture = await render(call.adapter, snapshot.docId, sizeOf(call), null);
  const blank = picture.rgba.every((value, i) => value === picture.rgba[i % 4]);
  const image = blank
    ? shrinkRgba({ ...picture, rgba: new Uint8ClampedArray(picture.rgba) }, BLANK_SIZE)
    : picture;
  return {
    image,
    text: `The whole canvas of "${snapshot.name}", ${snapshot.width}x${snapshot.height}` +
      `${frame === null ? '' : `, frame ${frame}`}${blank ? ': it is blank' : ''}.`,
    meta: { frame, width: image.width, height: image.height, documentWidth: snapshot.width, documentHeight: snapshot.height },
  };
}, inFront);

const swatch = (hex: string): RgbaImage => ({
  width: 1,
  height: 1,
  rgba: new Uint8Array([...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)), 255]),
});

/** Swatches in reading order, numbered when asked. */
function swatches(colors: string[], numbered: boolean): RgbaImage {
  const columns = Math.min(8, colors.length);
  const layout = gridLayout(columns, Math.ceil(colors.length / columns), 1, 1, SWATCH_SIZE);
  return composeContactSheet(layout, colors.map((color, i) => ({ image: swatch(color), label: numbered ? `${i + 1}` : '' })));
}

export const colorView = afterwards(async (call, snapshot, result) => {
  if (call.tool === 'color_pick') {
    const x = call.args.x as number;
    const y = call.args.y as number;
    const width = Math.min(PICK_AREA, snapshot.width);
    const height = Math.min(PICK_AREA, snapshot.height);
    const start = (at: number, side: number, full: number) => Math.min(full - side, Math.max(0, Math.floor(at - side / 2)));
    const crop = { x: start(x, width, snapshot.width), y: start(y, height, snapshot.height), width, height };
    const around = await render(call.adapter, snapshot.docId, PICK_AREA, null, crop);
    const color = (result.opacity as number) > 0 ? (result.color as string) : null;
    const tiles = [...(color ? [swatch(color)] : []), around].map((image) => ({ image, label: '' }));
    const area = `the ${width}x${height} area around (${x}, ${y})`;
    return {
      image: composeContactSheet(gridLayout(tiles.length, 1, width, height, 128), tiles),
      text: color ? `Left: the picked colour ${color}. Right: ${area}.` : `Nothing is painted at that point. This is ${area}.`,
      meta: { color, crop },
    };
  }
  const { foreground, background, palettes } = call.adapter.getColors();
  if (call.tool === 'palette_create') {
    const palette = palettes.find((p) => p.id === result.paletteId);
    if (!palette) return null;
    const listed = palette.colors.map((c, i) => `${i + 1} ${c.name ? `${c.name} ` : ''}${c.color}`);
    return {
      image: swatches(palette.colors.map((c) => c.color), true),
      text: `"${palette.name}", swatches in reading order: ${listed.join(', ')}.`,
      meta: { paletteId: palette.id },
    };
  }
  return {
    image: swatches([foreground, background], false),
    text: `Left swatch: foreground ${foreground}. Right swatch: background ${background}.`,
    meta: { foreground, background },
  };
});

/** A picture the export wrote, scaled to at most `size`. */
async function readBack(call: LiveViewCall, path: string, size: number, longest: number) {
  const bytes = await call.adapter.groups.files.readImage(path);
  return call.adapter.groups.raster.decodePicture(bytes, longest > size ? 'contain' : 'original', { width: size, height: size });
}

export const exportView = afterwards(async (call, snapshot, result) => {
  if (call.tool === 'image_export') {
    const longest = Math.max(result.width as number, result.height as number);
    const image = await readBack(call, result.path as string, sizeOf(call), longest);
    return { image, text: 'The written picture, read back from the file.', meta: { source: 'file' } };
  }
  if (result.status === 'running') {
    return { image: null, text: 'The export is still running, so there is no picture yet.', meta: {} };
  }
  if (result.status !== 'done') return null;

  const sheet = (images: RgbaImage[], labels: string[], width: number, height: number) => {
    const columns = Math.min(3, images.length);
    const layout = gridLayout(columns, Math.ceil(images.length / columns), width, height, TILE_SIZE);
    return composeContactSheet(layout, images.map((image, i) => ({ image, label: labels[i] })));
  };

  if (result.format === 'png_sequence') {
    const total = result.total as number;
    const files = spread(Array.from({ length: total }, (_, i) => i + 1), MAX_FRAMES);
    const longest = Math.max(result.width as number, result.height as number);
    const images: RgbaImage[] = [];
    for (const n of files) {
      images.push(await readBack(call, `${result.path}/frame_${String(n).padStart(4, '0')}.png`, TILE_SIZE, longest));
    }
    return {
      image: sheet(images, files.map(String), result.width as number, result.height as number),
      text: `${files.length} of ${total} PNGs, read back from the file of each. Each label is the file number.`,
      meta: { source: 'file', files },
    };
  }

  const { timeline } = snapshot;
  if (!timeline) return null;
  const frames = spread(Array.from({ length: timeline.totalFrames }, (_, i) => i), MAX_FRAMES);
  const valid = new Set(snapshot.layers.map((l) => l.id));
  const images: RgbaImage[] = [];
  for (const f of frames) images.push(await render(call.adapter, snapshot.docId, TILE_SIZE, f));
  return {
    image: sheet(images, frames.map((f) => frameLabel(timeline, f, valid)), snapshot.width, snapshot.height),
    text: `${frames.length} frames of "${snapshot.name}" as it is now, from the canvas, not read back from the file.`,
    meta: { source: 'canvas', frames },
  };
}, inFront);
