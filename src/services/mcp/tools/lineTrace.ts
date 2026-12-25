/**
 * `line_trace`: the ink of a layer, or of one of the artist's reference pictures, as editable vector
 * strokes, so that an agent can then change one line by its ID.
 */
import type { VectorKnot, VectorStroke } from '../../../types/editor';
import type { TraceKnot, TracedStroke } from '../../../utils/lineTrace';
import { traceLinesAsync } from '../../../utils/lineTraceAsync';
import { cropRgba, fitSize, type Rect } from '../../../utils/pixelPatch';
import { MCP_LIMITS, coordinate, layerId, objectSchema, revision, unitInterval } from '../mcpSchema';
import { ToolError, findLayer, type McpTool, type McpToolContext } from '../mcpToolKit';
import { guardCommit } from './commitGuard';
import { rectSchema, type PictureFit } from './raster';
import { readReference, requireShared } from './references';
import { addStrokes, bounded, pointCount, vectorDestination } from './vector';

const NOTHING = 'Nothing was changed.';
const MAX_SIDE = 4096;
/** What the engine lets one vector layer hold (`vector_layer.rs`). */
const MAX_STROKES = 5_000;
const MAX_POINTS = 200_000;
const SMALLER = 'Trace a crop, raise minLength or lower detail';

/** The ink to trace, and where its pixels lie on the canvas. */
interface Source {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
}

function requireSize({ width, height }: { width: number; height: number }) {
  if (width > MAX_SIDE || height > MAX_SIDE) {
    throw new ToolError(`That is ${width}x${height}; line_trace takes at most ${MAX_SIDE}x${MAX_SIDE}. Give a crop. ${NOTHING}`);
  }
}

async function layerSource({ args, ctx, adapter, snapshot }: McpToolContext): Promise<Source | null> {
  const layer = findLayer(snapshot, args.layerId as string);
  if (layer.type !== 'raster') {
    throw new ToolError(`Layer "${layer.name}" is a ${layer.type} layer; only a raster layer or cel has ink to trace. ${NOTHING}`);
  }
  const crop = args.crop as Rect | undefined;
  if (crop) requireSize(crop);
  const painted = await adapter.groups.raster.readLayer(ctx.docId, layer.id);
  if (!painted) return null;
  const { x, y, width, height } = crop ?? painted;
  requireSize({ width, height });
  return { rgba: crop ? cropRgba(painted, crop) : painted.rgba, width, height, x, y, scale: 1 };
}

/** Traced at the picture's own size and placed as `reference_place` would, so no detail is lost. */
async function referenceSource(tool: McpToolContext): Promise<Source> {
  const { args, snapshot } = tool;
  const { picture } = await readReference({ ...tool, args: { id: args.reference, crop: args.crop } });
  requireSize(picture);
  const size = fitSize((args.fit as PictureFit | undefined) ?? 'contain', picture, snapshot);
  return {
    ...picture,
    x: Math.round((args.x as number | undefined) ?? (snapshot.width - size.width) / 2),
    y: Math.round((args.y as number | undefined) ?? (snapshot.height - size.height) / 2),
    scale: size.width / picture.width,
  };
}

/** A traced stroke as the layer stores it, moved and scaled onto the canvas. */
function placed(stroke: TracedStroke, { x, y, scale }: Source, target: string): VectorStroke {
  const round = (v: number) => Math.round(v * 100) / 100;
  const filled = stroke.holes !== undefined;
  const base = filled ? 1 : round(stroke.knots.reduce((most, k) => Math.max(most, k[2] * scale), 0.5));
  const knot = (k: TraceKnot): VectorKnot => {
    const width = filled ? 1 : round(k[2] * scale);
    return {
      x: round(x + k[0] * scale),
      y: round(y + k[1] * scale),
      pressure: Math.max(0.05, Math.min(1, width / base)),
      width,
      timestamp: 0,
    };
  };
  return bounded({
    id: '',
    layerId: target,
    tool: 'pen',
    // Without handles this is a polygon, which keeps a shape's corners.
    ...(filled
      ? {
          curveType: 'bezier' as const,
          fillColor: stroke.color,
          fillRule: 'evenodd' as const,
          contours: stroke.holes!.map((hole) => ({ knots: hole.map(knot), closed: true })),
        }
      : {}),
    closed: stroke.closed,
    knots: stroke.knots.map(knot),
    color: filled ? 'none' : stroke.color,
    baseWidth: base,
    opacity: stroke.opacity,
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
  });
}

/** The canvas the traced strokes cover; a filled shape has no line around it to add. */
function extent(strokes: VectorStroke[]) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const stroke of strokes) {
    for (const k of stroke.knots) {
      const r = stroke.fillColor ? 0 : k.width / 2;
      x0 = Math.min(x0, k.x - r);
      y0 = Math.min(y0, k.y - r);
      x1 = Math.max(x1, k.x + r);
      y1 = Math.max(y1, k.y + r);
    }
  }
  return { x: Math.floor(x0), y: Math.floor(y0), width: Math.ceil(x1) - Math.floor(x0), height: Math.ceil(y1) - Math.floor(y0) };
}

export const lineTraceTools: McpTool[] = [
  {
    name: 'line_trace',
    title: 'Trace into editable lines',
    description:
      'Trace ink into editable vector lines and filled shapes. crop and lengths are source pixels.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        reference: { type: 'string' },
        crop: rectSchema,
        fit: { type: 'string', enum: ['contain', 'cover', 'original'] },
        x: coordinate,
        y: coordinate,
        newLayer: objectSchema({ name: { type: 'string' }, aboveLayerId: layerId }, ['name']),
        targetLayerId: layerId,
        detail: unitInterval,
        minLength: { type: 'number' },
        maxLineWidth: { type: 'number' },
        color: { type: 'string' },
      },
      ['expectedRevision']
    ),
    kind: 'write',
    async run(tool) {
      const { args, options } = tool;
      const reference = args.reference !== undefined;
      if ((args.layerId === undefined) !== reference) throw new ToolError(`Give layerId or reference, one of the two. ${NOTHING}`);
      if (!reference && (args.fit !== undefined || args.x !== undefined || args.y !== undefined)) {
        throw new ToolError(`fit, x and y place a reference; a traced layer stays where it is. ${NOTHING}`);
      }
      if ((args.newLayer === undefined) === (args.targetLayerId === undefined)) {
        throw new ToolError(`Give newLayer or targetLayerId, one of the two. ${NOTHING}`);
      }
      const color = (args.color as string | undefined)?.toUpperCase();
      if (color !== undefined && !/^#[0-9A-F]{6}$/.test(color)) throw new ToolError(`color must be #RRGGBB. ${NOTHING}`);
      const wanted = args.newLayer as { name: string; aboveLayerId?: string } | undefined;
      const newLayer = wanted && { ...wanted, name: wanted.name.slice(0, MCP_LIMITS.maxLayerName) };
      const destinationIn = (context: McpToolContext) =>
        vectorDestination({ ...context, args: { newLayer, layerId: args.targetLayerId } });

      const check = await guardCommit(tool);
      // A target that cannot take strokes is refused before the slow part.
      destinationIn(tool);
      const source = reference ? await referenceSource(tool) : await layerSource(tool);
      const traced = source
        ? await traceLinesAsync(source.rgba, source.width, source.height, {
            detail: args.detail as number | undefined,
            minLength: args.minLength as number | undefined,
            maxLineWidth: args.maxLineWidth as number | undefined,
            color,
          })
        : { strokes: [], dropped: 0, busy: undefined };
      const snapshot = await check();
      if (reference) requireShared(tool);
      const target = destinationIn({ ...tool, snapshot });
      if (traced.busy) {
        throw new ToolError(
          `That ink has ${traced.busy} line ends and forks, far more than a layer of ${MAX_STROKES} strokes can hold. ${NOTHING} ${SMALLER}, or clean it first (ink_extract despeckle).`
        );
      }
      if (!source || !traced.strokes.length) {
        const short = traced.dropped ? ` (${traced.dropped} shorter than minLength)` : '';
        throw new ToolError(`No ink was found to trace${short}. ${NOTHING} Check the source with raster_read or reference_view.`);
      }

      const made = traced.strokes.map((stroke) => placed(stroke, source, target.id ?? ''));
      const held = target.id === undefined ? [] : (findLayer(snapshot, target.id).vectorStrokes ?? []);
      const points = made.reduce((n, s) => n + pointCount(s), 0);
      const total = held.length + made.length;
      const totalPoints = held.reduce((n, s) => n + pointCount(s), points);
      if (total > MAX_STROKES || totalPoints > MAX_POINTS) {
        throw new ToolError(
          `That would make ${total} strokes and ${totalPoints} points on one layer, which holds ${MAX_STROKES} and ${MAX_POINTS}. ${NOTHING} ${SMALLER}, or use another layer.`
        );
      }

      options.onCursor?.(made.slice(0, 32).map((s) => s.knots));
      const { layerId: written } = await addStrokes(tool, target, made, 'Agent: trace lines');
      const shapes = made.filter((s) => s.fillColor).length;
      const lines = made.length - shapes;
      return tool.finishWrite(
        `Traced ${lines} line(s) and ${shapes} filled shape(s) onto vector layer ${written}: ${points} points, ${traced.dropped} short bit(s) dropped. vector_list gives their IDs for vector_edit.`,
        [written],
        { layerId: written, lines, shapes, points, dropped: traced.dropped, bounds: extent(made) }
      );
    },
  },
];
