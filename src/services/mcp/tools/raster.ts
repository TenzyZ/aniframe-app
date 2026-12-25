/**
 * A layer's own pixels: read and replace regions, import into a drawing, clean up scanned line
 * art and look at full size with transparency. Writes name their layer, so they never need the
 * playhead or the artist's active layer to move.
 */
import { getFolderDescendantIds } from '../../../hooks/layerManager/layerTreeOps';
import { isFolderLikeLayer, type LayerItem } from '../../../types/editor';
import { buildCelVisibilityOverrides, getCelSpanAtFrame, MAIN_TRACK_ID, trackView } from '../../../utils/animationEngine';
import { compositeOver, cropRgba, intersectRect, shrinkRgba, unionRect, type Rect, type Rgba } from '../../../utils/pixelPatch';
import { extractInkAsync } from '../../../utils/scanCleanupAsync';
import { guideToShow, withGuide } from '../liveView/guide';
import { MCP_LIMITS, celTrack, coordinate, frame, hexColor, layerId, objectSchema, revision, type JsonSchema } from '../mcpSchema';
import {
  ToolError,
  findLayer,
  isBackgroundLayer,
  isCel,
  isLockedWithAncestors,
  requireTimeline,
  requireTrack,
  textResult,
  type McpEditorAdapter,
  type McpEditorSnapshot,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import { guardCommit, requireIdle } from './commitGuard';

export type PictureFit = 'contain' | 'cover' | 'original';

export interface RasterAdapter {
  /** The painted part of a layer's own pixels, ignoring opacity and masks; null when blank. */
  readLayer(docId: string, layerId: string): Promise<(Rect & { rgba: Uint8ClampedArray }) | null>;
  /** Replaces a rectangle of a layer, transparency included, as one undo step. */
  writeRect(docId: string, layerId: string, rect: Rect, rgba: Uint8ClampedArray, label: string): Promise<void>;
  /** A picture file as pixels, scaled to the canvas as `fit` asks. */
  decodePicture(bytes: Uint8Array, fit: PictureFit, canvas: { width: number; height: number }): Promise<Rgba>;
  /** The composite on transparency. */
  render(docId: string, view: { maxSize: number; crop: Rect | null; visibility: Record<string, boolean> }): Promise<Rgba>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    raster: RasterAdapter;
  }
}

const MAX_SIDE = 4096;
/** Leaves room below the 12 MiB message limit once base64 encoded. */
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const MAX_DATA_LENGTH = 12 * 1024 * 1024;

export const rectSchema: JsonSchema = objectSchema(
  {
    x: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
    y: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
    width: { type: 'integer', minimum: 1, maximum: MAX_SIDE },
    height: { type: 'integer', minimum: 1, maximum: MAX_SIDE },
  },
  ['x', 'y', 'width', 'height']
);

export const pictureProperties: Record<string, JsonSchema> = {
  path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Full path of a picture up to 32 MB.' },
  data: { type: 'string', minLength: 1, maxLength: MAX_DATA_LENGTH, description: 'The picture file as base64.' },
};

export async function readPicture({ args, adapter, options }: McpToolContext): Promise<Uint8Array> {
  const path = args.path as string | undefined;
  const data = args.data as string | undefined;
  if ((path === undefined) === (data === undefined)) throw new ToolError('Give path or data, not both.');
  if (path !== undefined) {
    if (!options.link) throw new ToolError('Reading a file needs the permanent agent connection. Send the picture as data instead.');
    return adapter.groups.files.readImage(path);
  }
  try {
    return Uint8Array.from(atob(data!.replace(/^data:image\/[a-z]+;base64,/, '')), (c) => c.charCodeAt(0));
  } catch {
    throw new ToolError('data is not valid base64.');
  }
}

export async function decodePicture(tool: McpToolContext, bytes: Uint8Array, fit: PictureFit): Promise<Rgba> {
  try {
    return await tool.adapter.groups.raster.decodePicture(bytes, fit, tool.snapshot);
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : 'That picture could not be decoded.');
  }
}

function requireRasterLayer(snapshot: McpEditorSnapshot, id: string) {
  const layer = findLayer(snapshot, id);
  if (layer.type !== 'raster') throw new ToolError(`Layer "${layer.name}" is a ${layer.type} layer. Only raster layers have pixels to use.`);
  return layer;
}

/** A layer whose pixels and transparency may be replaced. A cel need not be the one shown. */
function requireWritableLayer(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, id: string) {
  const layer = requireRasterLayer(snapshot, id);
  if (isBackgroundLayer(layer)) throw new ToolError('The Background paper layer is reserved for the artist. Create a layer first.');
  if (isLockedWithAncestors(snapshot, layer)) throw new ToolError(`Layer "${layer.name}" is locked by the artist.`);
  if (layer.alphaLocked) throw new ToolError(`Layer "${layer.name}" has its transparency locked.`);
  if (!adapter.isLayerEffectivelyVisible(id)) throw new ToolError(`Layer "${layer.name}" is hidden.`);
  return layer;
}

export function pngResult(image: Rgba, text: string, structured: Record<string, unknown>) {
  const png = encodeRgbaPng(image.width, image.height, image.rgba);
  if (png.length > MAX_PNG_BYTES) throw new ToolError('That picture is too large to send. Give a smaller crop or maxSize.');
  return {
    content: [
      { type: 'image' as const, data: bytesToBase64(png), mimeType: 'image/png' as const },
      { type: 'text' as const, text },
    ],
    structuredContent: structured,
  };
}

function requireInside(snapshot: McpEditorSnapshot, rect: Rect) {
  if (rect.x + rect.width > snapshot.width || rect.y + rect.height > snapshot.height) {
    throw new ToolError(`The area must lie inside the ${snapshot.width}x${snapshot.height} document.`);
  }
}

/**
 * Puts a picture into the drawing shown at `args.frame`, at `args.x`/`args.y` or centred, without
 * moving the playhead. `stillAllowed` is asked last, right before the pixels are written.
 */
export async function putIntoDrawing(tool: McpToolContext, load: () => Promise<Rgba>, stillAllowed?: () => void) {
  const { args, ctx, adapter, snapshot } = tool;
  const check = await guardCommit(tool);
  const at = args.frame as number;
  const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
  const drawingAt = (current: McpEditorSnapshot) => {
    const timeline = requireTimeline(current);
    requireTrack(timeline, track);
    const span = getCelSpanAtFrame(trackView(timeline, track), at, new Set(current.layers.map((l) => l.id)));
    if (!span) throw new ToolError(`Frame ${at} has no drawing. Make one with cel_create first.`);
    return requireWritableLayer(adapter, current, span.layerId);
  };
  drawingAt(snapshot);
  const picture = await load();
  const placed = {
    ...picture,
    x: Math.round((args.x as number | undefined) ?? (snapshot.width - picture.width) / 2),
    y: Math.round((args.y as number | undefined) ?? (snapshot.height - picture.height) / 2),
  };
  const visible = intersectRect(placed, { x: 0, y: 0, width: snapshot.width, height: snapshot.height });
  if (!visible) throw new ToolError('The picture would lie outside the canvas.');
  const layer = drawingAt(await check());
  const existing = await adapter.groups.raster.readLayer(ctx.docId, layer.id);
  const replace = args.mode === 'replace';
  const area = replace ? unionRect(existing, visible) : visible;
  const incoming = cropRgba(placed, area);
  const rgba = replace ? incoming : compositeOver(cropRgba(existing, area), incoming);
  drawingAt(await check());
  stillAllowed?.();
  await adapter.groups.raster.writeRect(ctx.docId, layer.id, area, rgba, 'Agent: import into drawing');
  return tool.finishWrite(
    `Put a ${picture.width}x${picture.height} picture into "${layer.name}" (frame ${at}) at (${placed.x}, ${placed.y}).`,
    [layer.id],
    { layerId: layer.id, frame: at, x: placed.x, y: placed.y, width: picture.width, height: picture.height }
  );
}

export const rasterTools: McpTool[] = [
  {
    name: 'raster_read',
    title: 'Read layer pixels',
    description:
      "Read one raster layer's own pixels as a full-size PNG with transparency, without layer opacity or masks. crop picks the area; without it you get the painted part. Works on any cel, shown or not.",
    schema: objectSchema({ layerId, crop: rectSchema }, ['layerId']),
    kind: 'read',
    async run({ args, adapter, ctx, snapshot, options }) {
      const layer = requireRasterLayer(snapshot, args.layerId as string);
      const crop = args.crop as Rect | undefined;
      if (crop) requireInside(snapshot, crop);
      // Reading a layer ends a stroke in progress.
      await requireIdle(adapter, options);
      const painted = await adapter.groups.raster.readLayer(ctx.docId, layer.id);
      const area = crop ?? (painted && { x: painted.x, y: painted.y, width: painted.width, height: painted.height });
      if (!area) return textResult(`Layer "${layer.name}" has nothing painted on it.`, { layerId: layer.id, empty: true });
      if (area.width > MAX_SIDE || area.height > MAX_SIDE) throw new ToolError(`Give a crop of at most ${MAX_SIDE}x${MAX_SIDE}.`);
      const rgba = cropRgba(painted, area);
      const empty = !rgba.some((value, i) => i % 4 === 3 && value > 0);
      return pngResult(
        { width: area.width, height: area.height, rgba },
        `"${layer.name}" at (${area.x}, ${area.y}), ${area.width}x${area.height}.`,
        { layerId: layer.id, ...area, empty }
      );
    },
  },
  {
    name: 'raster_write',
    title: 'Replace layer pixels',
    description:
      'Replace a rectangle of a raster layer, transparency included, with top left at x, y. Give data (an 8-bit PNG, used pixel for pixel) or clear with a size to erase. One undo step. Works on any cel without moving the playhead.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        x: rectSchema.properties!.x,
        y: rectSchema.properties!.y,
        data: pictureProperties.data,
        clear: objectSchema({ width: rectSchema.properties!.width, height: rectSchema.properties!.height }, ['width', 'height']),
      },
      ['expectedRevision', 'layerId', 'x', 'y']
    ),
    kind: 'write',
    destructive: true,
    async run(tool) {
      const { args, ctx, adapter, snapshot } = tool;
      const check = await guardCommit(tool);
      const id = args.layerId as string;
      requireWritableLayer(adapter, snapshot, id);
      const clear = args.clear as { width: number; height: number } | undefined;
      if ((args.data === undefined) === (clear === undefined)) throw new ToolError('Give data or clear, not both.');
      const patch = clear ? null : await decodePicture(tool, await readPicture(tool), 'original');
      const rect = { x: args.x as number, y: args.y as number, width: (clear ?? patch!).width, height: (clear ?? patch!).height };
      requireInside(snapshot, rect);
      const layer = requireWritableLayer(adapter, await check(), id);
      const rgba = patch?.rgba ?? new Uint8ClampedArray(rect.width * rect.height * 4);
      await adapter.groups.raster.writeRect(ctx.docId, layer.id, rect, rgba, clear ? 'Agent: clear area' : 'Agent: replace pixels');
      return tool.finishWrite(
        `${clear ? 'Cleared' : 'Replaced'} ${rect.width}x${rect.height} at (${rect.x}, ${rect.y}) on "${layer.name}".`,
        [layer.id],
        { layerId: layer.id, ...rect }
      );
    },
  },
  {
    name: 'cel_import',
    title: 'Import into a drawing',
    description:
      'Put a picture straight into the drawing shown at a frame, without moving the playhead. mode over (default) paints it on top; replace swaps the whole drawing for it. Give path (permanent connection only) or data.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        frame,
        track: celTrack,
        ...pictureProperties,
        fit: { type: 'string', enum: ['contain', 'cover', 'original'], description: 'Defaults to contain.' },
        x: { ...coordinate, description: 'Left edge of the placed picture. Defaults to centred.' },
        y: { ...coordinate, description: 'Top edge of the placed picture. Defaults to centred.' },
        mode: { type: 'string', enum: ['over', 'replace'] },
      },
      ['expectedRevision', 'frame']
    ),
    kind: 'write',
    destructive: true,
    async run(tool) {
      const fit = (tool.args.fit as PictureFit | undefined) ?? 'contain';
      return putIntoDrawing(tool, async () => decodePicture(tool, await readPicture(tool), fit));
    },
  },
  {
    name: 'ink_extract',
    title: 'Clean up line art',
    description:
      'Turn scanned line art on a raster layer into soft-edged ink on transparency, in one undo step. adaptive (default) copes with uneven lighting; global cuts at threshold. despeckle removes dots up to that many pixels. Duplicate the layer first to keep the scan.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        method: { type: 'string', enum: ['adaptive', 'global'] },
        threshold: { type: 'integer', minimum: 1, maximum: 254, description: 'global only: greys at or above this are paper. Defaults to 160.' },
        window: { type: 'integer', minimum: 3, maximum: 511, description: 'adaptive only: neighbourhood size. Defaults to 31.' },
        bias: { type: 'integer', minimum: 0, maximum: 128, description: 'adaptive only: how much darker than its surroundings ink is. Defaults to 20.' },
        softness: { type: 'integer', minimum: 1, maximum: 128, description: 'Width of the soft edge in grey levels. Leave out to fit how dark the ink is.' },
        despeckle: { type: 'integer', minimum: 0, maximum: 4096, description: 'Defaults to 0.' },
        color: { ...hexColor, description: 'Ink colour. Defaults to black.' },
      },
      ['expectedRevision', 'layerId']
    ),
    kind: 'write',
    destructive: true,
    async run(tool) {
      const { args, ctx, adapter, snapshot } = tool;
      const check = await guardCommit(tool);
      const id = args.layerId as string;
      requireWritableLayer(adapter, snapshot, id);
      const layer = requireWritableLayer(adapter, await check(), id);
      const scan = await adapter.groups.raster.readLayer(ctx.docId, layer.id);
      if (!scan) throw new ToolError(`Layer "${layer.name}" has nothing painted on it.`);
      const hex = (args.color as string | undefined) ?? '#000000';
      const rgba = await extractInkAsync(scan.rgba, scan.width, scan.height, {
        method: (args.method as 'adaptive' | 'global' | undefined) ?? 'adaptive',
        threshold: (args.threshold as number | undefined) ?? 160,
        window: (args.window as number | undefined) ?? 31,
        bias: (args.bias as number | undefined) ?? 20,
        softness: args.softness as number | undefined,
        despeckle: (args.despeckle as number | undefined) ?? 0,
        color: [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number],
      });
      requireWritableLayer(adapter, await check(), id);
      await adapter.groups.raster.writeRect(ctx.docId, layer.id, scan, rgba, 'Agent: clean up line art');
      return tool.finishWrite(`Cleaned up the line art on "${layer.name}".`, [layer.id], { layerId: layer.id });
    },
  },
  {
    name: 'full_preview',
    title: 'Full-size preview',
    description:
      'Look at the whole canvas, or one layer or folder alone, at full size with transparency. frame looks at another moment without moving the playhead. paper false leaves out the Background. guide true also shows the tracing guide.',
    schema: objectSchema({
      layerId: { ...layerId, description: 'Show this layer or folder alone, even a cel that is not current.' },
      frame,
      crop: rectSchema,
      maxSize: { type: 'integer', minimum: 64, maximum: MAX_SIDE, description: 'Longest side. Defaults to full size, up to 4096.' },
      paper: { type: 'boolean' },
      guide: { type: 'boolean' },
    }),
    kind: 'read',
    async run({ args, adapter, ctx, snapshot, options }) {
      const at = args.frame as number | undefined;
      const only = args.layerId as string | undefined;
      const crop = (args.crop as Rect | undefined) ?? null;
      if (crop) requireInside(snapshot, crop);
      const timeline = at === undefined ? snapshot.timeline : requireTimeline(snapshot);
      if (timeline && at !== undefined && at >= timeline.totalFrames) {
        throw new ToolError(`The timeline has ${timeline.totalFrames} frames (0..${timeline.totalFrames - 1}).`);
      }
      const visibility: Record<string, boolean> = timeline ? buildCelVisibilityOverrides(timeline, at ?? timeline.currentFrame) : {};
      // The renderer cannot show a clipped layer without its base, or anything inside what is hidden.
      let ownPixelsOf: LayerItem | null = null;
      if (only !== undefined) {
        const target = findLayer(snapshot, only);
        const chain = [target];
        for (let layer = target; layer.parentId; chain.push(layer)) layer = findLayer(snapshot, layer.parentId);
        if (chain.some((layer) => !layer.visible || layer.clipped)) {
          if (isFolderLikeLayer(target)) {
            throw new ToolError(
              `Folder "${target.name}" is hidden or clipped, so nothing would show. Make it visible with layer_update, or preview one of its layers.`
            );
          }
          ownPixelsOf = target;
        }
        const keep = new Set([...chain.map((layer) => layer.id), ...getFolderDescendantIds(snapshot.layers, only)]);
        for (const layer of snapshot.layers) if (!keep.has(layer.id)) visibility[layer.id] = false;
        if (isCel(snapshot, only)) visibility[only] = true;
      }
      if (args.paper === false) for (const layer of snapshot.layers.filter(isBackgroundLayer)) visibility[layer.id] = false;
      const area = crop ?? { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
      const maxSize = (args.maxSize as number | undefined) ?? Math.min(MAX_SIDE, Math.max(area.width, area.height));
      let image: Rgba;
      if (ownPixelsOf) {
        await requireIdle(adapter, options);
        const painted = await adapter.groups.raster.readLayer(ctx.docId, ownPixelsOf.id);
        image = shrinkRgba({ width: area.width, height: area.height, rgba: cropRgba(painted, area) }, maxSize);
      } else {
        image = await adapter.groups.raster.render(ctx.docId, { maxSize, crop, visibility });
      }
      const shown = guideToShow(ctx.docId, options.references);
      if (args.guide === true && 'guide' in shown) image = withGuide(image, area, shown.guide);
      return pngResult(
        image,
        `${image.width}x${image.height} pixels of the area ${area.width}x${area.height} at (${area.x}, ${area.y}).${
          ownPixelsOf ? ` "${ownPixelsOf.name}" is hidden or clipped, so these are its own pixels, without mask, opacity or effects.` : ''
        }`,
        { width: image.width, height: image.height, area }
      );
    },
  },
];

export const rasterGuide =
  'PIXELS: raster_read and raster_write copy exact regions of one layer, cel_import puts a picture into the drawing at a frame, and ink_extract turns a scan into ink on transparency. None of them moves the playhead. full_preview shows the canvas or one layer at full size with transparency. Coordinates are document pixels.';
