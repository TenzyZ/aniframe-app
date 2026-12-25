/**
 * Copy part of one layer or cel into another: pixels onto a raster layer, or whole strokes between
 * vector layers. Neither layer has to be shown, selected or at the playhead.
 */
import { isFolderLikeLayer, type VectorKnot, type VectorStroke } from '../../../types/editor';
import { listAnimationTracks } from '../../../utils/animationEngine';
import { intersectRect, unionRect, type Rect } from '../../../utils/pixelPatch';
import { tessellateStroke } from '../../../utils/vectorEngine';
import { paintTarget } from '../celTargeting';
import { MCP_LIMITS, layerId, objectSchema, region, revision, type JsonSchema } from '../mcpSchema';
import {
  ToolError,
  findLayer,
  parseRegion,
  requireEditableLayer,
  type McpEditorAdapter,
  type McpEditorSnapshot,
  type McpRegion,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';
import { guardCommit } from './commitGuard';

export interface CopyRegionRequest {
  sourceId: string;
  targetId: string;
  /** In the source's pixels; null copies the whole layer. */
  region: McpRegion | null;
  dx: number;
  dy: number;
  replace: boolean;
}

export interface CopyRegionAdapter {
  /**
   * Copies pixels as one undo step. `stillAllowed` runs with the region selected, right before the
   * write, and throws to stop it.
   */
  copyPixels(
    docId: string,
    request: CopyRegionRequest,
    stillAllowed: () => Promise<void>
  ): Promise<{ modified: boolean; dirtyRect: Rect }>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    copyRegion: CopyRegionAdapter;
  }
}

const LABEL = 'Agent: copy area';
const NOTHING = 'Nothing was changed.';

type Point = [number, number];

function copyTarget(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, id: string) {
  const { layer } = paintTarget(adapter, snapshot, id);
  if (layer.alphaLocked) throw new ToolError(`Layer "${layer.name}" has its transparency locked. ${NOTHING}`);
  return layer;
}

/** The rules of `celTarget` for a vector layer: a cel is checked at its own frame. */
function vectorTarget(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, id: string) {
  const timeline = snapshot.timeline;
  const exposure = timeline
    && listAnimationTracks(timeline).flatMap((track) => Object.entries(track.cels)).find(([, cel]) => cel === id);
  const view = timeline && exposure ? { ...snapshot, timeline: { ...timeline, currentFrame: Number(exposure[0]) } } : snapshot;
  return requireEditableLayer(adapter, view, id);
}

/** A stroke's outlines as drawn, curves flattened: the main one, then holes and further parts. */
function outlines(stroke: VectorStroke): VectorKnot[][] {
  return [{ knots: stroke.knots, closed: stroke.closed }, ...(stroke.contours ?? [])].map(({ knots, closed }) => {
    const curved = stroke.curveType === 'bezier' || knots.some((k) => k.handleIn || k.handleOut);
    return tessellateStroke(
      {
        ...stroke,
        knots: closed && !curved && knots.length > 2 ? [...knots, knots[0]] : knots,
        closed,
        curveType: curved ? 'bezier' : stroke.curveType,
      },
      16
    );
  });
}

/** Distance from a point to the polygon's edge, negative inside. */
function signedDistance(polygon: Point[], x: number, y: number): number {
  let inside = false;
  let nearest = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[j];
    const [bx, by] = polygon[i];
    if (ay > y !== by > y && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) inside = !inside;
    const [ex, ey] = [bx - ax, by - ay];
    const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey || 1)));
    nearest = Math.min(nearest, Math.hypot(x - ax - t * ex, y - ay - t * ey));
  }
  return inside ? -nearest : nearest;
}

function insideFill(parts: VectorKnot[][], x: number, y: number): boolean {
  let inside = false;
  for (const part of parts) {
    if (signedDistance(part.map((k) => [k.x, k.y]), x, y) < 0) inside = !inside;
  }
  return inside;
}

/** Whether any paint of the stroke lies in the area. */
function touches(stroke: VectorStroke, area: McpRegion | null): boolean {
  if (!area) return true;
  // What is painted on the layer is every stroke, and nothing is outside it.
  if (area.shape === 'layer_pixels') return !area.invert;
  if (area.shape === 'magic_wand') return false;
  const polygon: Point[] = area.shape === 'polygon' ? area.points : [
    [area.x, area.y],
    [area.x + area.width, area.y],
    [area.x + area.width, area.y + area.height],
    [area.x, area.y + area.height],
  ];
  const parts = outlines(stroke);
  const xs = polygon.map(([x]) => x);
  const ys = polygon.map(([, y]) => y);
  const [left, right] = [Math.min(...xs), Math.max(...xs)];
  const [top, bottom] = [Math.min(...ys), Math.max(...ys)];
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      const a = part[Math.max(0, i - 1)];
      const b = part[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y)));
      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        const from = a.width ?? stroke.baseWidth;
        const half = (from + ((b.width ?? stroke.baseWidth) - from) * t) / 2;
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        // A point well outside the polygon's box is not worth measuring against every edge.
        const reach = half + area.expand;
        if (!area.invert && (x < left - reach || x > right + reach || y < top - reach || y > bottom + reach)) continue;
        const distance = signedDistance(polygon, x, y);
        if (area.invert ? distance + half > area.expand : distance - half <= area.expand) return true;
      }
    }
  }
  // A filled shape can cover the area with its outline nowhere near it.
  return !area.invert && Boolean(stroke.fillColor) && polygon.some(([x, y]) => insideFill(parts, x, y));
}

function moved(stroke: VectorStroke, dx: number, dy: number, target: string): VectorStroke {
  const at = <T extends { x: number; y: number }>(p: T): T => ({ ...p, x: p.x + dx, y: p.y + dy });
  const shift = (knots: VectorKnot[]) =>
    knots.map((k) => ({
      ...at(k),
      ...(k.handleIn ? { handleIn: at(k.handleIn) } : {}),
      ...(k.handleOut ? { handleOut: at(k.handleOut) } : {}),
    }));
  const { minX, minY, maxX, maxY } = stroke.bounds;
  return {
    ...stroke,
    // The engine names a new stroke.
    id: '',
    layerId: target,
    knots: shift(stroke.knots),
    ...(stroke.contours ? { contours: stroke.contours.map((c) => ({ ...c, knots: shift(c.knots) })) } : {}),
    bounds: { minX: minX + dx, minY: minY + dy, maxX: maxX + dx, maxY: maxY + dy },
  };
}

function rectOf({ bounds }: VectorStroke): Rect {
  const x = Math.floor(bounds.minX);
  const y = Math.floor(bounds.minY);
  return { x, y, width: Math.ceil(bounds.maxX) - x, height: Math.ceil(bounds.maxY) - y };
}

const nothingToCopy = (tool: McpToolContext, targetLayerId: string) =>
  tool.finishWrite(
    `Nothing to copy: the area holds nothing, lands off the canvas or is already there. ${NOTHING}`,
    [],
    { targetLayerId, modified: false },
    false
  );

/** Between vector layers whole strokes are copied, so they stay editable. */
async function copyStrokes(tool: McpToolContext, check: () => Promise<McpEditorSnapshot>, request: CopyRegionRequest) {
  const { ctx, adapter, snapshot } = tool;
  const { sourceId, targetId, region: area, dx, dy } = request;
  const source = findLayer(snapshot, sourceId);
  if (source.type !== 'vector') {
    throw new ToolError(
      `Layer "${findLayer(snapshot, targetId).name}" is a vector layer, and the pixels of "${source.name}" cannot become strokes. Copy onto a raster layer, or trace them with line_trace. ${NOTHING}`
    );
  }
  if (area?.shape === 'magic_wand' || area?.feather || request.replace) {
    throw new ToolError(`Between vector layers strokes are copied whole: leave out magic_wand, feather and mode replace. ${NOTHING}`);
  }
  vectorTarget(adapter, snapshot, targetId);
  const current = await check();
  const target = vectorTarget(adapter, current, targetId);
  const canvas = { x: 0, y: 0, width: current.width, height: current.height };
  const add = (findLayer(current, sourceId).vectorStrokes ?? [])
    .filter((stroke) => !stroke.deleted && touches(stroke, area))
    .map((stroke) => moved(stroke, dx, dy, targetId))
    .filter((stroke) => intersectRect(rectOf(stroke), canvas));
  if (!add.length) return nothingToCopy(tool, targetId);
  await adapter.groups.vector.commit(ctx.docId, targetId, { add }, LABEL);
  const changed = intersectRect(add.map(rectOf).reduce<Rect | null>(unionRect, null)!, canvas)!;
  return tool.finishWrite(
    `Copied ${add.length} stroke(s) from "${source.name}" to "${target.name}".`,
    [targetId],
    { targetLayerId: targetId, ...changed, modified: true }
  );
}

const offset: JsonSchema = { type: 'integer', minimum: -MCP_LIMITS.maxCoordinate, maximum: MCP_LIMITS.maxCoordinate };

export const copyRegionTools: McpTool[] = [
  {
    name: 'layer_copy_region',
    title: 'Copy part of a layer',
    description:
      'Copy part of a layer or cel into another or itself, moved by dx, dy, as one undo step. Vector to vector: whole strokes.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId: { ...layerId, description: 'Copy from.' },
        targetLayerId: { ...layerId, description: 'Copy to.' },
        region,
        dx: offset,
        dy: offset,
        mode: { type: 'string', enum: ['over', 'replace'], description: 'over (default) paints on top; replace copies transparency too.' },
      },
      ['expectedRevision', 'layerId', 'targetLayerId']
    ),
    kind: 'write',
    destructive: true,
    async run(tool) {
      const { args, ctx, adapter, snapshot, options } = tool;
      const check = await guardCommit(tool);
      const request: CopyRegionRequest = {
        sourceId: args.layerId as string,
        targetId: args.targetLayerId as string,
        region: parseRegion(args.region),
        dx: (args.dx as number | undefined) ?? 0,
        dy: (args.dy as number | undefined) ?? 0,
        replace: args.mode === 'replace',
      };
      const source = findLayer(snapshot, request.sourceId);
      if (isFolderLikeLayer(source) || source.type === 'adjustment') {
        throw new ToolError(`Layer "${source.name}" has no pixels of its own to copy. ${NOTHING}`);
      }
      if (findLayer(snapshot, request.targetId).type === 'vector') return copyStrokes(tool, check, request);
      const target = copyTarget(adapter, snapshot, request.targetId);
      const history = await adapter.getHistoryKey(ctx.docId);
      // The full idle check comes first: once the region is selected it would see that selection.
      await check();
      let result: { modified: boolean; dirtyRect: Rect };
      try {
        result = await adapter.groups.copyRegion.copyPixels(ctx.docId, request, async () => {
          if ((await adapter.getHistoryKey(ctx.docId)) !== history) {
            throw new ToolError('The document changed meanwhile. Nothing was changed. Call canvas_state and try again.', {
              retryable: true,
            });
          }
          if (options.isRevoked?.()) throw new ToolError(`Agent access was turned off. ${NOTHING}`);
          copyTarget(adapter, tool.readSnapshot(), request.targetId);
        });
      } catch (err) {
        if (err instanceof ToolError) throw err;
        const why = err instanceof Error ? err.message : String(err);
        throw new ToolError(why.includes(NOTHING) ? why : `${why} ${NOTHING}`);
      }
      if (!result.modified) return nothingToCopy(tool, target.id);
      return tool.finishWrite(
        `Copied from "${source.name}" to "${target.name}".`,
        [target.id],
        { targetLayerId: target.id, ...result.dirtyRect, modified: true }
      );
    },
  },
];

export const copyRegionGuide =
  'layer_copy_region reuses something already drawn (a hand, an eye) in another cel or layer: give the region on the source and dx, dy to place it.';
